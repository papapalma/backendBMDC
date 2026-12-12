import { NextRequest, NextResponse } from 'next/server';
import { requireRoleAsync } from '@/middleware/auth';
import { successResponse, notFoundResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { getTraineeTodayAttendanceStatus, getTodayDatePHT } from '@/lib/traineeAttendanceStatus';

// OPTIONS /api/trainees/me/dashboard - Handle CORS preflight

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * GET /api/trainees/me/dashboard
 * Get all dashboard data for the current trainee in a single optimized call
 * Returns: profile, attendance stats, recent attendance, upcoming sessions
 */
export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireRoleAsync(request, ['trainee']);
  if ('error' in authResult) return authResult.error as NextResponse;

  const userId = authResult.user.userId;

  try {
    // Get trainee_id from trainee_accounts table, with fallback to trainees.user_id

    let traineeId: string | null = null;
    let tenantId: string | null = null;

    const { data: account, error: accErr } = await supabaseAdmin
      .from('trainee_accounts')
      .select('trainee_id, tenant_id')
      .eq('user_id', userId)
      .maybeSingle();

    if (account) {
      traineeId = account.trainee_id;
      tenantId = account.tenant_id;
    } else {
      // Fallback: trainee_accounts doesn't exist, query trainees by user_id
      const { data: traineeByUser, error: traineeUserErr } = await supabaseAdmin
        .from('trainees')
        .select('id, tenant_id')
        .eq('user_id', userId)
        .maybeSingle();

      if (traineeByUser) {
        traineeId = traineeByUser.id;
        tenantId = traineeByUser.tenant_id;
      }
    }

    if (!traineeId || !tenantId) {
      return notFoundResponse('Trainee profile not found for this user');
    }

    // Get trainee profile 
    const { data: traineeData, error: traineeError } = await supabaseAdmin
      .from('trainees')
      .select('*')
      .eq('id', traineeId)
      .single();

    if (traineeError) {
      console.error('[Dashboard] Error fetching trainee:', traineeError);
      return notFoundResponse('Failed to fetch trainee profile');
    }

    if (!traineeData) {
      return notFoundResponse('Trainee data not found');
    }

    // Execute all queries in parallel
    // First, get the trainee's current enrollment
    const { data: enrollments } = await supabaseAdmin
      .from('enrollments')
      .select('id, program_id, status')
      .eq('trainee_id', traineeId)
      .in('status', ['enrolled', 'active'])
      .order('created_at', { ascending: false })
      .limit(1);

    const currentEnrollment = enrollments && enrollments.length > 0 ? enrollments[0] : null;
    const programId = currentEnrollment?.program_id;
    const todayPht = getTodayDatePHT();

    const [programResult, attendanceResult, sessionsResult, allExcludedDatesResult] = await Promise.all([
      // Get program details if enrolled
      programId
        ? supabaseAdmin.from('programs').select('*').eq('id', programId).is('deleted_at', null).single()
        : Promise.resolve({ data: null, error: null }),

      // Get attendance records scoped to current tenant (and current program when enrolled)
      (() => {
        let q = supabaseAdmin
          .from('attendance')
          .select('id, status, check_in_time, check_out_time, program_sessions!inner(id, program_id, session_date, start_time, end_time, programs(name))')
          .eq('trainee_id', traineeId)
          .eq('tenant_id', tenantId)
          .order('check_in_time', { ascending: false });
        if (programId) q = q.eq('program_sessions.program_id', programId);
        return q;
      })(),

      // Get upcoming sessions if enrolled
      programId
        ? supabaseAdmin
          .from('program_sessions')
          .select('id, program_id, title, session_date, start_time, end_time, description, location, session_type')
          .eq('program_id', programId)
          .neq('status', 'cancelled')
          .gte('session_date', todayPht)
          .order('session_date', { ascending: true })
          .order('start_time', { ascending: true })
          .limit(10)
        : Promise.resolve({ data: [], error: null }),

      // Get ALL excluded dates (past + future) so historical stats accurately exclude holidays
      programId
        ? supabaseAdmin
          .from('attendance_exceptions')
          .select('id, exception_date, reason')
          .eq('tenant_id', tenantId)
          .or(`program_id.is.null,program_id.eq.${programId}`)
          .in('exception_type', ['no_attendance_day', 'holiday'])
          .order('exception_date', { ascending: true })
        : Promise.resolve({ data: [], error: null }),
    ]);

    const allExcludedDates = allExcludedDatesResult.data || [];
    const excludedDateSet = new Set(allExcludedDates.map((d: any) => d.exception_date));

    // Filter attendance records to exclude non-attendance dates
    const attendanceRecords = attendanceResult.data || [];
    const validAttendanceRecords = attendanceRecords.filter((record: any) => {
      const sessionDate = record.program_sessions?.session_date;
      return sessionDate && !excludedDateSet.has(sessionDate);
    });

    // Calculate attendance stats (excused counts as non-penalized attended/neutral)
    const totalSessions = validAttendanceRecords.length;
    const presentCount = validAttendanceRecords.filter((a: any) => a.status === 'present').length;
    const lateCount = validAttendanceRecords.filter((a: any) => a.status === 'late').length;
    const absentCount = validAttendanceRecords.filter((a: any) => a.status === 'absent').length;
    const excusedCount = validAttendanceRecords.filter((a: any) => a.status === 'excused').length;
    const countableSessions = totalSessions - excusedCount;
    const attendanceRate = countableSessions > 0 ? ((presentCount + lateCount) / countableSessions) * 100 : (excusedCount > 0 ? 100 : 0);

    const attendanceStats = {
      total_sessions: totalSessions,
      present_count: presentCount,
      late_count: lateCount,
      absent_count: absentCount,
      attendance_rate: Math.round(attendanceRate * 10) / 10,
    };

    const recentAttendance = validAttendanceRecords.slice(0, 5);

    const upcomingSessions = (sessionsResult.data || []).map((session: any) => ({
      ...session,
      is_excluded_date: excludedDateSet.has(session.session_date),
    }));

    // Map exception_date -> date for UpcomingEventsCard compatibility
    const upcomingExcludedDates = allExcludedDates
      .filter((d: any) => d.exception_date >= todayPht)
      .slice(0, 5)
      .map((d: any) => ({
        id: d.id,
        date: d.exception_date,
        exception_date: d.exception_date,
        reason: d.reason,
      }));

    // Build profile with program

    const profile = {
      ...traineeData,
      program: programResult.data || undefined,
    };

    // Compute today's attendance reminder status (for Quick Access badge & reminder banner)
    const todayAttendance = await getTraineeTodayAttendanceStatus({
      traineeId,
      tenantId,
      programId,
      programName: programResult.data?.name ?? null,
    });

    // Return all data in one response

    return successResponse({
      profile,
      attendanceStats,
      recentAttendance,
      upcomingSessions,
      excludedDates: upcomingExcludedDates,
      todayAttendance,
    });
  } catch (error: any) {
    console.error('[Dashboard] Unexpected error:', error);
    throw error; // Let withErrorHandler catch it
  }
});
