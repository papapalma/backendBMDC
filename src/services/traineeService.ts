import crypto from 'crypto';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { db } from '@/lib/db';
import { Trainee } from '@/types';
import { CreateTraineeInput, UpdateTraineeInput } from '@/utils/validators';
import { hashPassword } from '@/lib/auth';
import { deleteImageWithThumbnail, ensureThumbnailForImagePath } from '@/utils/fileUpload';
import { programService } from './programService';
import { TenantContext } from '@/middleware/tenantContext';
import { chunkIds } from '@/lib/supabasePagination';

export const DEFAULT_TRAINEE_PASSWORD = 'Admin123';

export class TraineeConflictError extends Error {
  public readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'TraineeConflictError';
    Object.setPrototypeOf(this, TraineeConflictError.prototype);
  }
}

export class TraineeService {
  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private async generateUniqueUsername(firstName: string, lastName: string): Promise<string> {
    const rawBase = `${(firstName || '').toLowerCase().replace(/[^a-z0-9]/g, '')}${(lastName || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const base = (rawBase || 'trainee').slice(0, 200);

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('username', candidate)
        .is('deleted_at', null)
        .maybeSingle();

      if (error && error.code !== 'PGRST116') {
        throw error;
      }

      if (!data) {
        return candidate;
      }
    }

    return `${base}_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  }

  private getLinkedAccountEmail(row: any): string | undefined {
    const links = row?.trainee_accounts;

    if (!links) return undefined;

    const firstLink = Array.isArray(links) ? links[0] : links;
    if (!firstLink) return undefined;

    const user = Array.isArray(firstLink.users) ? firstLink.users[0] : firstLink.users;
    const email = user?.email;

    return typeof email === 'string' && email.trim().length > 0 ? this.normalizeEmail(email) : undefined;
  }

  private getLatestActivityTimestamp(row: any): number {
    let latest = row?.created_at ? Date.parse(row.created_at) : 0;
    if (Number.isNaN(latest)) latest = 0;

    if (Array.isArray(row?.enrollments)) {
      for (const enrollment of row.enrollments) {
        if (enrollment?.status === 'dropped' || enrollment?.status === 'failed') continue;
        const createdTs = enrollment?.created_at ? Date.parse(enrollment.created_at) : 0;
        const enrolledDateTs = enrollment?.enrollment_date ? Date.parse(enrollment.enrollment_date) : 0;
        const ts = Math.max(
          Number.isNaN(createdTs) ? 0 : createdTs,
          Number.isNaN(enrolledDateTs) ? 0 : enrolledDateTs
        );
        if (ts > latest) {
          latest = ts;
        }
      }
    }

    return latest;
  }

  private async withThumbnail(trainee: Trainee): Promise<Trainee> {
    return {
      ...trainee,
      thumbnail_path: await ensureThumbnailForImagePath(trainee.photo_path ?? null),
    };
  }

  async getAllTrainees(context: TenantContext | null, filters?: {
    program_id?: string;
    status?: string;
    search?: string;
    tenant_id?: string;
    includeDeleted?: boolean;
  }): Promise<Trainee[]> {
    let query = supabaseAdmin
      .from('trainees')
      .select('*, trainee_accounts(user_id, users(email)), enrollments(*, program:programs(id, name))');

    // Apply tenant filtering for non-super-admin users

if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    // Also allow explicit tenant_id filter

if (filters?.tenant_id) {
      query = query.eq('tenant_id', filters.tenant_id);
    }
    
    // Exclude soft-deleted trainees by default (deleted_at IS NULL)

if (!filters?.includeDeleted) {
      query = query.is('deleted_at', null);
    }

if (filters?.program_id) {
      query = query.eq('program_id', filters.program_id);
    }

if (filters?.status) {
      query = query.eq('status', filters.status);
    }

if (filters?.search) {
      query = query.or(
        `first_name.ilike.%${filters.search}%,last_name.ilike.%${filters.search}%,email.ilike.%${filters.search}%`
      );
    }
    
    query = query.order('created_at', { ascending: false });
    
    const { data, error } = await query;
    
    if (error) throw error;

    const trainees = (data || []).map((row: any) => {
      const accountEmail = this.getLinkedAccountEmail(row);
      const { trainee_accounts: _ta, ...base } = row;

      return {
        ...base,
        email: accountEmail || row.email,
      };
    });

    // Surface newly re-enrolled existing trainees alongside newly registered ones
    trainees.sort((a: any, b: any) => this.getLatestActivityTimestamp(b) - this.getLatestActivityTimestamp(a));

    // Batch-fetch latest remark per trainee in 1 query for authorized non-training-staff roles
    const canIncludeRemarks = Boolean(context && context.role !== 'staff_training_coordinator');
    let latestRemarkByTrainee: Map<string, string> | null = null;

    if (canIncludeRemarks && trainees.length > 0) {
      try {
        const traineeIds = trainees.map((t: any) => t.id).filter(Boolean);
        // Chunk `.in()` to avoid PostgREST URL length errors when >500 trainees exist
        const remarkChunks = await Promise.all(
          chunkIds(traineeIds, 150).map(async (idChunk) => {
            let remarksQuery = supabaseAdmin
              .from('trainee_remarks')
              .select('trainee_id, remark, created_at')
              .in('trainee_id', idChunk)
              .order('created_at', { ascending: false });

            if (!context!.isSuperAdmin) {
              remarksQuery = remarksQuery.eq('tenant_id', context!.tenantId);
            }

            const { data: remarksData, error: remarksError } = await remarksQuery;
            if (remarksError) throw remarksError;
            return (remarksData || []) as Array<{ trainee_id: string; remark?: string | null }>;
          })
        );

        latestRemarkByTrainee = new Map<string, string>();
        for (const chunk of remarkChunks) {
          for (const entry of chunk) {
            if (entry.trainee_id && !latestRemarkByTrainee.has(entry.trainee_id)) {
              latestRemarkByTrainee.set(entry.trainee_id, entry.remark || '');
            }
          }
        }
      } catch {
        // Non-fatal: keep trainee list working even if remarks query is unavailable
        latestRemarkByTrainee = null;
      }
    }

    return Promise.all(
      trainees.map((trainee: any) =>
        this.withThumbnail({
          ...trainee,
          ...(latestRemarkByTrainee !== null
            ? { latest_remark: latestRemarkByTrainee.get(trainee.id) ?? '' }
            : {}),
        } as Trainee)
      )
    );
  }

  async getTraineeById(context: TenantContext | null, id: string, includeDeleted: boolean = false): Promise<Trainee | null> {
    let query = supabaseAdmin
      .from('trainees')
      .select('*, trainee_accounts(user_id, users(email)), enrollments(*)')
      .eq('id', id);

    // Apply tenant filtering for non-super-admin users

if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    // Exclude soft-deleted trainees by default

if (!includeDeleted) {
      query = query.is('deleted_at', null);
    }

const { data, error } = await query.maybeSingle();

    if (error && error.code !== 'PGRST116') {
      throw error;
    }

if (!data) {
      return null;
    }

const accountEmail = this.getLinkedAccountEmail(data);
    const { trainee_accounts: _ta, ...base } = data as any;

    return this.withThumbnail({
      ...base,
      email: accountEmail || base.email,
    } as Trainee);
  }

  async getTraineeByEmail(email: string, tenantId: string, includeDeleted: boolean = false): Promise<Trainee | null> {
    let query = supabaseAdmin
      .from('trainees')
      .select('*, trainee_accounts(user_id, users(email)), enrollments(*)')
      .eq('email', this.normalizeEmail(email))
      .eq('tenant_id', tenantId);

    // Exclude soft-deleted trainees by default

if (!includeDeleted) {
      query = query.is('deleted_at', null);
    }

const { data, error } = await query.single();
    
    if (error && error.code !== 'PGRST116') throw error;

    if (!data) {
      return null;
    }

    return this.withThumbnail(data as Trainee);
  }

  async createTrainee(traineeData: CreateTraineeInput & { tenantId?: string }): Promise<{ trainee: Trainee; temp_password: string; default_password: string }> {
    const { tenantId, ...rest } = traineeData as any;
    if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
      throw new Error('Tenant ID is required');
    }

    const normalizedEmail = this.normalizeEmail(traineeData.email);

    // Check if trainee email already exists within the same tenant (including archived rows)
    const { data: existingTraineeRow, error: existingTraineeError } = await supabaseAdmin
      .from('trainees')
      .select('id, deleted_at')
      .eq('tenant_id', tenantId)
      .ilike('email', normalizedEmail)
      .limit(1)
      .maybeSingle();

    if (existingTraineeError && existingTraineeError.code !== 'PGRST116') {
      throw existingTraineeError;
    }

    if (existingTraineeRow) {
      if (existingTraineeRow.deleted_at) {
        throw new TraineeConflictError(
          'An archived trainee with this email already exists. Restore the trainee from Archive instead.'
        );
      }
      throw new TraineeConflictError('A trainee with this email already exists');
    }

    // Check if an active user account already exists with this email
    const { data: existingUserByEmail, error: existingUserError } = await supabaseAdmin
      .from('users')
      .select('id')
      .ilike('email', normalizedEmail)
      .is('deleted_at', null)
      .limit(1)
      .maybeSingle();

    if (existingUserError && existingUserError.code !== 'PGRST116') {
      throw existingUserError;
    }

    if (existingUserByEmail) {
      throw new TraineeConflictError('An account with this email already exists');
    }

    // Enforce program enrollment capacity before creating user/trainee rows
    if (traineeData.program_id) {
      const capacity = await programService.assertProgramHasCapacity(traineeData.program_id, tenantId);
      if (!capacity.allowed) {
        throw new TraineeConflictError(
          capacity.reason || 'Program is at capacity and cannot accept new enrollments.'
        );
      }
    }

    // Create a user account with default password Admin123 first so trainee.user_id can be linked atomically
    const password_hash = await hashPassword(DEFAULT_TRAINEE_PASSWORD);
    const username = await this.generateUniqueUsername(traineeData.first_name, traineeData.last_name);

    const { data: userRecord, error: userError } = await supabaseAdmin
      .from('users')
      .insert({ email: normalizedEmail, username, password_hash, role: 'trainee' })
      .select('id')
      .single();

    if (userError || !userRecord) {
      throw userError || new Error('Failed to create trainee user account');
    }

    const createdUserId: string = userRecord.id;
    let createdTraineeId: string | null = null;
    let createdTraineeAccount = false;
    let createdUserTenant = false;
    let trainee: Trainee;

    try {
      const newTrainee: Partial<Trainee> & {
        tenant_id?: string;
        user_id?: string;
        is_verified?: boolean;
        registration_status?: string;
      } = {
        ...rest,
        email: normalizedEmail,
        user_id: createdUserId,
        is_verified: true,
        status: 'active',
        registration_status: 'completed',
        // NOTE: enrollment_date, program_id are NOT stored on trainees table (normalized schema)
        // These are managed exclusively via the enrollments table
        // Explicitly remove these fields to prevent schema errors
        program_id: undefined,
        enrollment_date: undefined,
        // Map camelCase tenantId → snake_case tenant_id for DB (Req 9.2)
        tenant_id: tenantId,
      };

      // Use supabaseAdmin to bypass RLS policies
      const { data, error } = await supabaseAdmin
        .from('trainees')
        .insert(newTrainee)
        .select()
        .single();

      if (error) throw error;
      trainee = data;
      createdTraineeId = trainee.id;

      const { error: accountError } = await supabaseAdmin
        .from('trainee_accounts')
        .insert({ trainee_id: trainee.id, user_id: createdUserId, tenant_id: tenantId });

      if (accountError) throw accountError;
      createdTraineeAccount = true;

      // Link user to tenant in users_tenants junction table for multi-tenant auth (fatal on error)
      const { error: userTenantError } = await supabaseAdmin
        .from('users_tenants')
        .insert({
          user_id: createdUserId,
          tenant_id: tenantId,
          is_primary: true,
        });

      if (userTenantError) throw userTenantError;
      createdUserTenant = true;
    } catch (err) {
      // Compensating deletes in reverse order without masking the original error
      if (createdUserTenant) {
        try {
          const { error: cleanupError } = await supabaseAdmin
            .from('users_tenants')
            .delete()
            .eq('user_id', createdUserId)
            .eq('tenant_id', tenantId);
          if (cleanupError) {
            console.error('[createTrainee] Rollback failed for users_tenants:', cleanupError);
          }
        } catch (cleanupErr) {
          console.error('[createTrainee] Rollback exception for users_tenants:', cleanupErr);
        }
      }

      if (createdTraineeAccount && createdTraineeId) {
        try {
          const { error: cleanupError } = await supabaseAdmin
            .from('trainee_accounts')
            .delete()
            .eq('trainee_id', createdTraineeId);
          if (cleanupError) {
            console.error('[createTrainee] Rollback failed for trainee_accounts:', cleanupError);
          }
        } catch (cleanupErr) {
          console.error('[createTrainee] Rollback exception for trainee_accounts:', cleanupErr);
        }
      }

      if (createdTraineeId) {
        try {
          const { error: cleanupError } = await supabaseAdmin
            .from('trainees')
            .delete()
            .eq('id', createdTraineeId);
          if (cleanupError) {
            console.error('[createTrainee] Rollback failed for trainees:', cleanupError);
          }
        } catch (cleanupErr) {
          console.error('[createTrainee] Rollback exception for trainees:', cleanupErr);
        }
      }

      try {
        const { error: cleanupError } = await supabaseAdmin
          .from('users')
          .delete()
          .eq('id', createdUserId);
        if (cleanupError) {
          console.error('[createTrainee] Rollback failed for users:', cleanupError);
        }
      } catch (cleanupErr) {
        console.error('[createTrainee] Rollback exception for users:', cleanupErr);
      }

      throw err;
    }

    // Create initial program enrollment in normalized enrollments table if program_id was provided
    if (traineeData.program_id) {
      const enrollDate = traineeData.enrollment_date
        ? traineeData.enrollment_date.slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const { error: enrollError } = await supabaseAdmin
        .from('enrollments')
        .insert({
          trainee_id: trainee.id,
          program_id: traineeData.program_id,
          enrollment_date: enrollDate,
          status: 'enrolled',
          source: 'direct',
          tenant_id: tenantId,
        });
      if (enrollError) {
        console.warn('[createTrainee] Failed to create initial enrollment:', enrollError);
      }
    }

    const traineeWithThumbnail = await this.withThumbnail(trainee);
    return {
      trainee: traineeWithThumbnail,
      temp_password: DEFAULT_TRAINEE_PASSWORD,
      default_password: DEFAULT_TRAINEE_PASSWORD,
    };
  }

  async updateTrainee(id: string, traineeData: UpdateTraineeInput): Promise<Trainee> {
    console.log('🔄 Updating trainee:', { id, data: traineeData });
    
    const existingTrainee = await this.getTraineeById(null, id);
    if (!existingTrainee) {
      console.error('❌ Trainee not found:', id);
      throw new Error('Trainee not found');
    }
    
    console.log('✅ Found existing trainee:', existingTrainee.email);

    const normalizedData: UpdateTraineeInput = {
      ...traineeData,
      ...(typeof traineeData.email === 'string'
        ? { email: this.normalizeEmail(traineeData.email) }
        : {}),
    };

    const emailChanged =
      typeof normalizedData.email === 'string' &&
      normalizedData.email !== this.normalizeEmail(existingTrainee.email);

    // NOTE: program_id and enrollment_date are no longer stored on trainees table (normalized schema)
    // Program enrollment is now exclusively managed via enrollments table
    // Remove these fields from update data if they were provided
    if ('program_id' in normalizedData) {
      delete (normalizedData as any).program_id;
    }
    if ('enrollment_date' in normalizedData) {
      delete (normalizedData as any).enrollment_date;
    }

    let linkedUserId: string | null = null;
    let resolvedViaEmailFallback = false;
    let nextEmail: string | null = null;

    // 1. Resolve linked user account via trainee_accounts
    const { data: accountLink, error: accountLinkError } = await supabaseAdmin
      .from('trainee_accounts')
      .select('user_id')
      .eq('trainee_id', id)
      .maybeSingle();

    if (accountLinkError && accountLinkError.code !== 'PGRST116') {
      throw accountLinkError;
    }

    linkedUserId = accountLink?.user_id ?? null;

    // If no trainee_accounts record, check if an active user exists with existing trainee email
    if (!linkedUserId) {
      const { data: userByEmail, error: userByEmailError } = await supabaseAdmin
        .from('users')
        .select('id')
        .ilike('email', this.normalizeEmail(existingTrainee.email))
        .is('deleted_at', null)
        .limit(1)
        .maybeSingle();

      if (userByEmailError && userByEmailError.code !== 'PGRST116') {
        throw userByEmailError;
      }

      if (userByEmail) {
        linkedUserId = userByEmail.id;
        resolvedViaEmailFallback = true;
      }
    }

    if (emailChanged) {
      nextEmail = normalizedData.email as string;

      let duplicateTraineeQuery = supabaseAdmin
        .from('trainees')
        .select('id')
        .ilike('email', nextEmail)
        .neq('id', id);

      if (existingTrainee.tenant_id) {
        duplicateTraineeQuery = duplicateTraineeQuery.eq('tenant_id', existingTrainee.tenant_id);
      }

      const { data: duplicateTrainee, error: duplicateTraineeError } = await duplicateTraineeQuery
        .limit(1)
        .maybeSingle();

      if (duplicateTraineeError && duplicateTraineeError.code !== 'PGRST116') {
        throw duplicateTraineeError;
      }

      if (duplicateTrainee) {
        throw new Error('A trainee with this email already exists');
      }

      let duplicateUserQuery = supabaseAdmin
        .from('users')
        .select('id')
        .ilike('email', nextEmail)
        .is('deleted_at', null);

      if (linkedUserId) {
        duplicateUserQuery = duplicateUserQuery.neq('id', linkedUserId);
      }

      const { data: duplicateUser, error: duplicateUserError } = await duplicateUserQuery
        .limit(1)
        .maybeSingle();

      if (duplicateUserError && duplicateUserError.code !== 'PGRST116') {
        throw duplicateUserError;
      }

      if (duplicateUser) {
        throw new Error('This email is already connected to another account');
      }
    }

    const photoWasUpdated = Object.prototype.hasOwnProperty.call(traineeData, 'photo_path');

    console.log('📊 Update Trainee Analysis:', {
      updatingEmail: emailChanged,
      hasPhotoUpdate: photoWasUpdated,
    });

    const updatePayload: Record<string, any> = {
      ...normalizedData,
      ...(linkedUserId ? { user_id: linkedUserId, is_verified: true } : {}),
    };

    // Use supabaseAdmin to bypass RLS policies
    const { data, error } = await supabaseAdmin
      .from('trainees')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();
    
    if (error) {
      console.error('❌ Supabase update error:', error);
      throw error;
    }

    if (
      photoWasUpdated &&
      existingTrainee.photo_path &&
      traineeData.photo_path !== existingTrainee.photo_path
    ) {
      await deleteImageWithThumbnail(existingTrainee.photo_path);
    }

    const targetEmail = nextEmail || this.normalizeEmail(data.email || existingTrainee.email);
    const effectiveTenantId = existingTrainee.tenant_id || (data as any)?.tenant_id;

    if (linkedUserId) {
      // Sync user email so users.email ALWAYS matches trainees.email
      const { error: syncUserEmailError } = await supabaseAdmin
        .from('users')
        .update({ email: targetEmail })
        .eq('id', linkedUserId);

      if (syncUserEmailError) {
        if (emailChanged) {
          await supabaseAdmin
            .from('trainees')
            .update({ email: this.normalizeEmail(existingTrainee.email) })
            .eq('id', id);

          throw new Error('Failed to sync trainee account email; trainee email update was reverted');
        }
        console.error('Failed to sync user email with trainee email:', syncUserEmailError);
      }

      // Ensure trainee_accounts and users_tenants link exist when tenant_id is known
      if (effectiveTenantId) {
        let canLinkTraineeAccount = true;

        if (resolvedViaEmailFallback) {
          const { data: existingAccountByUserId, error: existingAccountByUserIdError } = await supabaseAdmin
            .from('trainee_accounts')
            .select('trainee_id')
            .eq('user_id', linkedUserId)
            .limit(1)
            .maybeSingle();

          if (existingAccountByUserIdError && existingAccountByUserIdError.code !== 'PGRST116') {
            throw existingAccountByUserIdError;
          }

          if (existingAccountByUserId?.trainee_id && existingAccountByUserId.trainee_id !== id) {
            canLinkTraineeAccount = false;
          }
        }

        if (canLinkTraineeAccount) {
          const { error: upsertAccountError } = await supabaseAdmin
            .from('trainee_accounts')
            .upsert(
              { trainee_id: id, user_id: linkedUserId, tenant_id: effectiveTenantId },
              { onConflict: 'trainee_id' }
            );
          if (upsertAccountError) throw upsertAccountError;
        }

        const { error: upsertUserTenantError } = await supabaseAdmin
          .from('users_tenants')
          .upsert(
            { user_id: linkedUserId, tenant_id: effectiveTenantId, is_primary: true },
            { onConflict: 'user_id,tenant_id' }
          );
        if (upsertUserTenantError) throw upsertUserTenantError;
      }
    } else {
      // If trainee never had a user account, provision one with targetEmail & default Admin123 password
      const password_hash = await hashPassword(DEFAULT_TRAINEE_PASSWORD);
      const username = await this.generateUniqueUsername(
        data.first_name || existingTrainee.first_name || 'trainee',
        data.last_name || existingTrainee.last_name || ''
      );

      const { data: newUser, error: newUserError } = await supabaseAdmin
        .from('users')
        .insert({
          email: targetEmail,
          username,
          password_hash,
          role: 'trainee',
        })
        .select('id')
        .single();

      if (newUserError) {
        throw newUserError;
      }

      if (newUser) {
        if (effectiveTenantId) {
          const { error: upsertAccountError } = await supabaseAdmin
            .from('trainee_accounts')
            .upsert(
              { trainee_id: id, user_id: newUser.id, tenant_id: effectiveTenantId },
              { onConflict: 'trainee_id' }
            );
          if (upsertAccountError) throw upsertAccountError;

          const { error: upsertUserTenantError } = await supabaseAdmin
            .from('users_tenants')
            .upsert(
              { user_id: newUser.id, tenant_id: effectiveTenantId, is_primary: true },
              { onConflict: 'user_id,tenant_id' }
            );
          if (upsertUserTenantError) throw upsertUserTenantError;
        }

        const { error: linkTraineeError } = await supabaseAdmin
          .from('trainees')
          .update({ user_id: newUser.id, is_verified: true })
          .eq('id', id);
        if (linkTraineeError) throw linkTraineeError;

        (data as any).user_id = newUser.id;
        (data as any).is_verified = true;
      }
    }

    console.log('✅ Trainee updated successfully');
    return this.withThumbnail(data);
  }

  async deleteTrainee(id: string): Promise<void> {
    // Soft delete: set deleted_at to current timestamp

const { error } = await supabaseAdmin
      .from('trainees')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id);

    if (error) throw error;
    
    console.log(`✅ Trainee ${id} soft-deleted successfully`);
  }

  async restoreTrainee(id: string): Promise<Trainee> {
    // Restore a soft-deleted trainee by clearing deleted_at

const { data, error } = await supabaseAdmin
      .from('trainees')
      .update({ deleted_at: null })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    console.log(`✅ Trainee ${id} restored successfully`);
    return this.withThumbnail(data);
  }


  async getTraineesByProgram(programId: string, tenantId: string): Promise<Trainee[]> {
    return this.getAllTrainees(null, { program_id: programId, tenant_id: tenantId });
  }

  async resetTraineePassword(context: TenantContext | null, id: string): Promise<{ email: string; default_password: string; message: string }> {
    const trainee = await this.getTraineeById(context, id);
    if (!trainee) {
      throw new Error('Trainee not found');
    }

    const password_hash = await hashPassword(DEFAULT_TRAINEE_PASSWORD);
    const normalizedEmail = this.normalizeEmail(trainee.email);
    const effectiveTenantId = trainee.tenant_id || context?.tenantId;

    // 1. Check if user account exists by trainee_accounts or email
    let userId: string | null = null;
    let resolvedViaEmailFallback = false;

    const { data: traineeAccount, error: traineeAccountError } = await supabaseAdmin
      .from('trainee_accounts')
      .select('user_id')
      .eq('trainee_id', id)
      .maybeSingle();

    if (traineeAccountError && traineeAccountError.code !== 'PGRST116') {
      throw traineeAccountError;
    }

    if (traineeAccount?.user_id) {
      userId = traineeAccount.user_id;
    } else {
      const { data: userByEmail, error: userByEmailError } = await supabaseAdmin
        .from('users')
        .select('id')
        .ilike('email', normalizedEmail)
        .is('deleted_at', null)
        .limit(1)
        .maybeSingle();

      if (userByEmailError && userByEmailError.code !== 'PGRST116') {
        throw userByEmailError;
      }

      if (userByEmail?.id) {
        userId = userByEmail.id;
        resolvedViaEmailFallback = true;
      }
    }

    if (userId) {
      // Update existing user password
      const { error: updateError } = await supabaseAdmin
        .from('users')
        .update({ password_hash })
        .eq('id', userId);

      if (updateError) throw updateError;

      if (resolvedViaEmailFallback && effectiveTenantId) {
        const { data: existingAccountByUserId, error: existingAccountByUserIdError } = await supabaseAdmin
          .from('trainee_accounts')
          .select('trainee_id')
          .eq('user_id', userId)
          .limit(1)
          .maybeSingle();

        if (existingAccountByUserIdError && existingAccountByUserIdError.code !== 'PGRST116') {
          throw existingAccountByUserIdError;
        }

        const userAlreadyLinkedElsewhere =
          Boolean(existingAccountByUserId?.trainee_id) && existingAccountByUserId!.trainee_id !== trainee.id;

        if (!userAlreadyLinkedElsewhere) {
          const { error: linkAccountError } = await supabaseAdmin
            .from('trainee_accounts')
            .upsert(
              { trainee_id: trainee.id, user_id: userId, tenant_id: effectiveTenantId },
              { onConflict: 'trainee_id' }
            );
          if (linkAccountError) throw linkAccountError;
        }
      }
    } else {
      // Create user account if it doesn't exist yet
      const username = await this.generateUniqueUsername(trainee.first_name, trainee.last_name);

      const { data: newUser, error: createError } = await supabaseAdmin
        .from('users')
        .insert({ email: normalizedEmail, username, password_hash, role: 'trainee' })
        .select('id')
        .single();

      if (createError || !newUser) {
        throw createError || new Error('Failed to create trainee user account');
      }
      userId = newUser.id;

      if (effectiveTenantId) {
        const { error: accountInsertError } = await supabaseAdmin
          .from('trainee_accounts')
          .upsert(
            { trainee_id: trainee.id, user_id: userId, tenant_id: effectiveTenantId },
            { onConflict: 'trainee_id' }
          );
        if (accountInsertError) throw accountInsertError;
      }
    }

    // 2. Ensure users_tenants link exists for tenant login
    if (effectiveTenantId && userId) {
      const { data: existingUserTenant, error: existingUserTenantError } = await supabaseAdmin
        .from('users_tenants')
        .select('user_id')
        .eq('user_id', userId)
        .eq('tenant_id', effectiveTenantId)
        .maybeSingle();

      if (existingUserTenantError && existingUserTenantError.code !== 'PGRST116') {
        throw existingUserTenantError;
      }

      if (!existingUserTenant) {
        const { error: insertUserTenantError } = await supabaseAdmin
          .from('users_tenants')
          .insert({ user_id: userId, tenant_id: effectiveTenantId, is_primary: true });
        if (insertUserTenantError) throw insertUserTenantError;
      }
    }

    // 3. Ensure trainee registration_status is completed, status is active, is_verified is true, and user_id is linked
    const { error: traineeUpdateError } = await supabaseAdmin
      .from('trainees')
      .update({
        registration_status: 'completed',
        status: 'active',
        is_verified: true,
        ...(userId ? { user_id: userId } : {}),
      })
      .eq('id', id);

    if (traineeUpdateError) throw traineeUpdateError;

    return {
      email: normalizedEmail,
      default_password: DEFAULT_TRAINEE_PASSWORD,
      message: 'Password successfully reset to default Admin123',
    };
  }
}

export const traineeService = new TraineeService();
