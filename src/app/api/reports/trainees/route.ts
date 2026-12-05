/**
 * GET /api/reports/trainees — trainee analytics (tenant-scoped, Req 4.6)
 *
 * Updated to enforce tenant context so each LGU only sees its own trainees.
 */
import { NextRequest, NextResponse } from 'next/server';

import { requireTenantContext } from '@/middleware/tenantContext';

import { successResponse, forbiddenResponse } from '@/utils/responses';

import { withErrorHandler } from '@/middleware/errorHandler';

import { handleOptionsRequest } from '@/middleware/cors';

import { supabaseAdmin } from '@/lib/supabase-admin';
import { fetchAllRows } from '@/lib/supabasePagination';

// OPTIONS /api/reports/trainees - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/reports/trainees - Get trainee analytics report (tenant-scoped)
export const GET = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, role, isSuperAdmin } = ctxResult.context;

  const allowedRoles = ['local_admin', 'staff_training_coordinator'];
  if (!allowedRoles.includes(role) && !isSuperAdmin) {
    return forbiddenResponse('Insufficient permissions to view trainee reports');
  }

const { searchParams } = new URL(request.url);

  const startDate = searchParams.get('startDate') || searchParams.get('start_date') || undefined;
  const endDate = searchParams.get('endDate') || searchParams.get('end_date') || undefined;
  const endDateExclusive = endDate ? new Date(`${endDate}T00:00:00.000Z`) : undefined;
  if (endDateExclusive && !Number.isNaN(endDateExclusive.getTime())) {
    endDateExclusive.setUTCDate(endDateExclusive.getUTCDate() + 1);
  }

  const programId = searchParams.get('program') || searchParams.get('program_id') || undefined;
  const status = searchParams.get('status') || undefined;
  const employmentStatus = searchParams.get('employment_status') || undefined;
  const traineeStatus = searchParams.get('trainee_status') || undefined;

  const targetTenantId = isSuperAdmin
    ? searchParams.get('tenant_id') || tenantId
    : tenantId;

  // Query all active/completed enrollments for the tenant/program (do not restrict enrollment_date
  // to the report's activity date range, which would strip current program assignments from trainees
  // who enrolled prior to the selected period).
  const buildEnrollmentsQuery = () => {
    let query = supabaseAdmin
      .from('enrollments')
      .select('id, trainee_id, program_id, status, enrollment_date, tenant_id')
      .eq('tenant_id', targetTenantId);

    if (programId) query = query.eq('program_id', programId);
    if (status) {
      query = query.eq('status', status);
    } else {
      query = query.in('status', ['enrolled', 'active', 'completed']);
    }
    return query.order('enrollment_date', { ascending: true });
  };

  const buildTraineesQuery = () => {
    let query = supabaseAdmin
      .from('trainees')
      .select('id, first_name, last_name, employment_status, status')
      .eq('tenant_id', targetTenantId)
      .is('deleted_at', null);

    if (employmentStatus) query = query.eq('employment_status', employmentStatus);
    if (traineeStatus) query = query.eq('status', traineeStatus);
    return query.order('last_name', { ascending: true });
  };

  const [
    rawEnrollmentRows,
    { data: programs, error: programsError },
    traineeRows,
    activeTraineeIdRows,
  ] = await Promise.all([
    fetchAllRows<any>(buildEnrollmentsQuery),
    supabaseAdmin.from('programs').select('id, name').eq('tenant_id', targetTenantId).is('deleted_at', null),
    fetchAllRows<any>(buildTraineesQuery),
    fetchAllRows<{ id: string }>(() =>
      supabaseAdmin.from('trainees').select('id').eq('tenant_id', targetTenantId).is('deleted_at', null)
    ),
  ]);

  if (programsError) throw programsError;

  const programRows = programs || [];

  const programNameById = new Map(
    programRows.map((p) => [p.id as string, p.name as string])
  );
  const activeTraineeIds = new Set(activeTraineeIdRows.map((t) => t.id));
  // Exclude enrollments belonging to soft-deleted trainees or soft-deleted programs
  const enrollmentRows = rawEnrollmentRows.filter(
    (enrollment: any) =>
      activeTraineeIds.has(enrollment.trainee_id) && programNameById.has(enrollment.program_id)
  );
  const traineeProgramsById = new Map<string, string[]>();
  for (const enrollment of enrollmentRows) {
    const tid = enrollment.trainee_id as string;
    const pid = enrollment.program_id as string;
    const existing = traineeProgramsById.get(tid);
    if (!existing) {
      traineeProgramsById.set(tid, [pid]);
    } else if (!existing.includes(pid)) {
      existing.push(pid);
    }
  }

  const byProgram: { [key: string]: number } = {};
  const byStatus: { [key: string]: number } = {};
  const trendMap: { [key: string]: number } = {};

  for (const enrollment of enrollmentRows) {
    const programName: string =
      (programNameById.get(enrollment.program_id as string) as string) || 'Unknown Program';
    byProgram[programName] = (byProgram[programName] ?? 0) + 1;

    const statusStr: string = String(enrollment.status);
    byStatus[statusStr] = (byStatus[statusStr] ?? 0) + 1;

    const dateKey: string =
      ((enrollment.enrollment_date || '').split('T')[0]) || 'unknown';
    trendMap[dateKey] = (trendMap[dateKey] ?? 0) + 1;
  }

  const enrollmentTrend = Object.entries(trendMap)
    .filter(([date]) => date !== 'unknown')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }));

  const completedCount = byStatus.completed || 0;

  const completionRate =
    enrollmentRows.length > 0
      ? Number(((completedCount / enrollmentRows.length) * 100).toFixed(2))
      : 0;

  const matchedTraineeRows = programId
    ? traineeRows.filter((trainee: any) =>
        traineeProgramsById.get(trainee.id)?.includes(programId)
      )
    : traineeRows;

  const employmentStatusCounts = matchedTraineeRows.reduce((counts: Record<string, number>, trainee: any) => {
    const employmentStatus = trainee.employment_status || 'Unknown';
    counts[employmentStatus] = (counts[employmentStatus] || 0) + 1;
    return counts;
  }, {});

  const employmentStatusRecords = matchedTraineeRows.map((trainee: any) => {
    const enrolledProgramIds = traineeProgramsById.get(trainee.id) || [];
    const selectedProgramId = programId
      ? (enrolledProgramIds.includes(programId) ? programId : null)
      : (enrolledProgramIds[0] || null);
    const programLabel = programId
      ? (programNameById.get(selectedProgramId || '') || 'No program')
      : (enrolledProgramIds
          .map((pid) => programNameById.get(pid))
          .filter((name): name is string => Boolean(name))
          .join(', ') || 'No program');

    return {
      id: trainee.id,
      name: `${trainee.first_name || ''} ${trainee.last_name || ''}`.trim(),
      employmentStatus: trainee.employment_status || 'Unknown',
      traineeStatus: trainee.status || 'Unknown',
      programId: selectedProgramId,
      program: programLabel,
    };
  });

  return successResponse({
    tenantId: targetTenantId,
    totalEnrollments: enrollmentRows.length,
    byProgram,
    byStatus,
    enrollmentTrend,
    completionRate,
    employmentStatusCounts,
    employmentStatusRecords,
  });
});
