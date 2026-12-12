import { NextRequest, NextResponse } from 'next/server';
import { requireAuthAsync } from '@/middleware/auth';
import { successResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { fetchAllRows } from '@/lib/supabasePagination';
import { handleOptionsRequest } from '@/middleware/cors';

// OPTIONS /api/trainees/stats - Handle CORS preflight

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/trainees/stats - Get trainee statistics for the current tenant

export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireAuthAsync(request);
  if ('error' in authResult) return authResult.error as NextResponse;

  const tenantId = authResult.user.tenantId;
  const isSuperAdmin = authResult.user.role === 'super_admin' || tenantId === 'platform';

  const [trainees, programs, rawEnrollments] = await Promise.all([
    fetchAllRows<any>(() => {
      let q = supabaseAdmin.from('trainees').select('id, status').is('deleted_at', null);
      if (!isSuperAdmin) q = q.eq('tenant_id', tenantId);
      return q;
    }),
    fetchAllRows<any>(() => {
      let q = supabaseAdmin.from('programs').select('id, name').is('deleted_at', null);
      if (!isSuperAdmin) q = q.eq('tenant_id', tenantId);
      return q;
    }),
    fetchAllRows<any>(() => {
      let q = supabaseAdmin
        .from('enrollments')
        .select('trainee_id, program_id')
        .in('status', ['enrolled', 'active']);
      if (!isSuperAdmin) q = q.eq('tenant_id', tenantId);
      return q;
    }),
  ]);

  const activeTraineeIds = new Set(trainees.map((t) => t.id as string));
  const enrollments = rawEnrollments.filter((e) => activeTraineeIds.has(e.trainee_id as string));

  const programNameById = new Map<string, string>(
    programs.map((p) => [p.id as string, p.name as string])
  );

  // FIX: Aggregate from enrollments table instead of trainees.program_id
  const byProgram: Record<string, number> = {};
  enrollments.forEach((enrollment) => {
    const programName = programNameById.get(enrollment.program_id as string) || 'Unknown Program';
    byProgram[programName] = (byProgram[programName] || 0) + 1;
  });

  // Include unassigned trainees (no active enrollments)
  const enrolledTraineeIds = new Set(enrollments.map((e) => e.trainee_id as string));
  const unassignedCount = trainees.filter((t) => !enrolledTraineeIds.has(t.id as string)).length;
  if (unassignedCount > 0) {
    byProgram['Unassigned'] = unassignedCount;
  }

  return successResponse({
    totalTrainees: trainees.length,
    active: trainees.filter((t) => t.status === 'active').length,
    inactive: trainees.filter((t) => t.status === 'inactive').length,
    completed: trainees.filter((t) => t.status === 'completed').length,
    dropped: trainees.filter((t) => t.status === 'dropped').length,
    byProgram,
  });
});
