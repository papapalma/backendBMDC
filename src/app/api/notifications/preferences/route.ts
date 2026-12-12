import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuthAsync } from '@/middleware/auth';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { successResponse } from '@/utils/responses';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { resolveTraineeForUser } from '@/lib/resolveTraineeId';

const updatePreferencesSchema = z.object({
  email_enabled: z.boolean().optional(),
  push_enabled: z.boolean().optional(),
});

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * GET /api/notifications/preferences
 * Returns persisted notification preferences for the authenticated user.
 * Trainees read from `trainee_notification_preferences`; staff/admin users fall back to client storage.
 */
export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireAuthAsync(request);
  if ('error' in authResult) return authResult.error as NextResponse;

  const { userId, tenantId, role } = authResult.user;
  if (role === 'trainee' && tenantId && tenantId !== 'platform') {
    const trainee = await resolveTraineeForUser(userId, tenantId);
    if (trainee) {
      const { data } = await supabaseAdmin
        .from('trainee_notification_preferences')
        .select('email_enabled, push_enabled')
        .eq('tenant_id', tenantId)
        .eq('trainee_id', trainee.id)
        .maybeSingle();

      return successResponse({
        email_enabled: data?.email_enabled ?? true,
        push_enabled: data?.push_enabled ?? true,
        persistedToServer: true,
      });
    }
  }

  return successResponse({
    email_enabled: null,
    push_enabled: null,
    persistedToServer: false,
  });
});

/**
 * PUT /api/notifications/preferences
 * Persists notification preferences to `trainee_notification_preferences` for trainees.
 */
export const PUT = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireAuthAsync(request);
  if ('error' in authResult) return authResult.error as NextResponse;

  const body = await request.json();
  const parsed = updatePreferencesSchema.parse(body);

  const { userId, tenantId, role } = authResult.user;
  if (role === 'trainee' && tenantId && tenantId !== 'platform') {
    const trainee = await resolveTraineeForUser(userId, tenantId);
    if (trainee) {
      const upsertRow: Record<string, unknown> = {
        tenant_id: tenantId,
        trainee_id: trainee.id,
      };
      if (parsed.email_enabled !== undefined) upsertRow.email_enabled = parsed.email_enabled;
      if (parsed.push_enabled !== undefined) upsertRow.push_enabled = parsed.push_enabled;

      const { data, error } = await supabaseAdmin
        .from('trainee_notification_preferences')
        .upsert(upsertRow, { onConflict: 'tenant_id,trainee_id' })
        .select('email_enabled, push_enabled')
        .single();

      if (error) throw error;
      return successResponse({
        email_enabled: data.email_enabled,
        push_enabled: data.push_enabled,
        persistedToServer: true,
      });
    }
  }

  return successResponse({
    email_enabled: parsed.email_enabled ?? null,
    push_enabled: parsed.push_enabled ?? null,
    persistedToServer: false,
  });
});
