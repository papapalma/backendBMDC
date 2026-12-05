import { supabaseAdmin } from '@/lib/supabase-admin';

export interface ResolvedUserIdentity {
  displayName?: string;
  avatar?: string;
}

interface UserIdentityInput {
  id: string;
  email?: string | null;
  role?: string | null;
}

interface TraineeIdentityRow {
  first_name?: string | null;
  last_name?: string | null;
  photo_path?: string | null;
  thumbnail_path?: string | null;
  tenant_id?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatFullName(firstName?: string | null, lastName?: string | null): string | undefined {
  const full = [firstName?.trim(), lastName?.trim()].filter(Boolean).join(' ').trim();
  return full || undefined;
}

function pickAvatar(photoPath?: string | null, thumbnailPath?: string | null): string | undefined {
  const raw = (photoPath && photoPath.trim()) || (thumbnailPath && thumbnailPath.trim()) || '';
  return raw || undefined;
}

function unwrapSingle<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

/**
 * Resolves a user's real full name and profile photo path from trainees/instructors.
 * Never throws so auth endpoints remain resilient to partial records or schema states.
 */
export async function resolveUserIdentity(
  user: UserIdentityInput,
  tenantId?: string | null
): Promise<ResolvedUserIdentity> {
  if (!user?.id) return {};

  const scopedTenantId = tenantId && UUID_RE.test(tenantId) ? tenantId : undefined;

  try {
    if (user.role === 'trainee') {
      // Stage 1: Primary link via trainee_accounts
      const accountQuery = supabaseAdmin
        .from('trainee_accounts')
        .select('trainee_id, trainees(first_name, last_name, photo_path, thumbnail_path, tenant_id)')
        .eq('user_id', user.id);

      const accountResult = typeof (accountQuery as any)?.maybeSingle === 'function'
        ? await (accountQuery as any).maybeSingle()
        : null;

      const linkedTrainee = unwrapSingle<TraineeIdentityRow>(accountResult?.data?.trainees);
      if (
        linkedTrainee &&
        (!scopedTenantId ||
          !linkedTrainee.tenant_id ||
          linkedTrainee.tenant_id.toLowerCase() === scopedTenantId.toLowerCase())
      ) {
        return {
          displayName: formatFullName(linkedTrainee.first_name, linkedTrainee.last_name),
          avatar: pickAvatar(linkedTrainee.photo_path, linkedTrainee.thumbnail_path),
        };
      }

      // Stage 2: Direct trainees lookup by user_id
      let byUserQuery: any = supabaseAdmin
        .from('trainees')
        .select('first_name, last_name, photo_path, thumbnail_path, tenant_id')
        .eq('user_id', user.id);

      if (scopedTenantId && typeof byUserQuery?.eq === 'function') {
        byUserQuery = byUserQuery.eq('tenant_id', scopedTenantId);
      }
      if (typeof byUserQuery?.order === 'function') {
        byUserQuery = byUserQuery.order('created_at', { ascending: false });
      }
      if (typeof byUserQuery?.limit === 'function') {
        byUserQuery = byUserQuery.limit(1);
      }

      const byUserResult = typeof byUserQuery?.maybeSingle === 'function'
        ? await byUserQuery.maybeSingle()
        : null;

      if (byUserResult?.data) {
        const row = byUserResult.data as TraineeIdentityRow;
        return {
          displayName: formatFullName(row.first_name, row.last_name),
          avatar: pickAvatar(row.photo_path, row.thumbnail_path),
        };
      }

      // Stage 3: Fallback lookup by email
      if (user.email) {
        let byEmailQuery: any = supabaseAdmin
          .from('trainees')
          .select('first_name, last_name, photo_path, thumbnail_path, tenant_id');

        if (typeof byEmailQuery?.ilike === 'function') {
          byEmailQuery = byEmailQuery.ilike('email', user.email.trim());
        } else if (typeof byEmailQuery?.eq === 'function') {
          byEmailQuery = byEmailQuery.eq('email', user.email.trim().toLowerCase());
        }
        if (scopedTenantId && typeof byEmailQuery?.eq === 'function') {
          byEmailQuery = byEmailQuery.eq('tenant_id', scopedTenantId);
        }
        if (typeof byEmailQuery?.order === 'function') {
          byEmailQuery = byEmailQuery.order('created_at', { ascending: false });
        }
        if (typeof byEmailQuery?.limit === 'function') {
          byEmailQuery = byEmailQuery.limit(1);
        }

        const byEmailResult = typeof byEmailQuery?.maybeSingle === 'function'
          ? await byEmailQuery.maybeSingle()
          : null;

        if (byEmailResult?.data) {
          const row = byEmailResult.data as TraineeIdentityRow;
          return {
            displayName: formatFullName(row.first_name, row.last_name),
            avatar: pickAvatar(row.photo_path, row.thumbnail_path),
          };
        }
      }

      return {};
    }

    // Non-trainee users: check instructors table by email
    if (user.email) {
      let instQuery: any = supabaseAdmin
        .from('instructors')
        .select('first_name, last_name, photo_path, tenant_id');

      if (typeof instQuery?.ilike === 'function') {
        instQuery = instQuery.ilike('email', user.email.trim());
      } else if (typeof instQuery?.eq === 'function') {
        instQuery = instQuery.eq('email', user.email.trim().toLowerCase());
      }
      if (typeof instQuery?.limit === 'function') {
        instQuery = instQuery.limit(1);
      }

      const instResult = typeof instQuery?.maybeSingle === 'function'
        ? await instQuery.maybeSingle()
        : null;

      const inst = instResult?.data as
        | { first_name?: string | null; last_name?: string | null; photo_path?: string | null; tenant_id?: string | null }
        | null;

      if (
        inst &&
        (!scopedTenantId ||
          !inst.tenant_id ||
          inst.tenant_id.toLowerCase() === scopedTenantId.toLowerCase())
      ) {
        return {
          displayName: formatFullName(inst.first_name, inst.last_name),
          avatar: pickAvatar(inst.photo_path, null),
        };
      }
    }
  } catch {
    // Non-critical enrichment: never break authentication if lookup fails
  }

  return {};
}
