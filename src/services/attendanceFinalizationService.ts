import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds, fetchAllRows } from '@/lib/supabasePagination';
import { getPHTDateComponents } from '@/lib/timezone';

export const AUTO_ABSENT_NOTE = 'Auto-marked absent (no morning/afternoon attendance)';

export interface FinalizePastAttendanceOptions {
  tenantId?: string;
  programId?: string;
  startDate?: string;
  endDate?: string;
  now?: Date;
}

export interface FinalizePastAttendanceResult {
  todayPHT: string;
  sessionsChecked: number;
  insertedAbsentCount: number;
  updatedHalfDayCount: number;
}

type PastSessionRow = {
  id: string;
  program_id: string;
  session_date: string;
  tenant_id: string | null;
};

type ExceptionRow = {
  exception_date: string;
  exception_type: string | null;
  program_id: string | null;
  trainee_id: string | null;
};

type EnrollmentRow = {
  program_id: string;
  trainee_id: string;
  tenant_id: string | null;
};

type ExistingAttendanceRow = {
  id: string;
  session_id: string;
  trainee_id: string;
  status: string;
  morning_status: string | null;
  afternoon_status: string | null;
  submission_method: string | null;
};

/**
 * Current calendar date (YYYY-MM-DD) in Philippine Time (Asia/Manila, UTC+8).
 */
export function getTodayPHT(now: Date = new Date()): string {
  const { year, month, date } = getPHTDateComponents(now);
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
}

/**
 * Idempotently finalize attendance for past training sessions (strictly before
 * midnight PHT of `todayPHT`):
 *
 * 1. Full-day missed (no morning & no afternoon record, not on an excluded date
 *    or trainee exception): inserts `status = 'absent'`, `morning_status = 'absent'`,
 *    `afternoon_status = 'absent'` with `ignoreDuplicates: true` so existing
 *    records and staff/admin manual overrides are NEVER overwritten.
 * 2. Half-day missed (`submission_method === 'self_service'` with one half-day
 *    still null/'pending'): sets only the missed half-day column to `'absent'`
 *    while preserving top-level `status` (`'present'` or `'late'`).
 */
export async function finalizePastAttendance(
  options: FinalizePastAttendanceOptions = {}
): Promise<FinalizePastAttendanceResult> {
  const todayPHT = getTodayPHT(options.now);
  const { tenantId, programId, startDate, endDate } = options;

  if (startDate && startDate >= todayPHT) {
    return {
      todayPHT,
      sessionsChecked: 0,
      insertedAbsentCount: 0,
      updatedHalfDayCount: 0,
    };
  }

  const sessions = await fetchAllRows<PastSessionRow>(() => {
    let query = supabaseAdmin
      .from('program_sessions')
      .select('id, program_id, session_date, tenant_id')
      .lt('session_date', todayPHT);

    if (tenantId) query = query.eq('tenant_id', tenantId);
    if (programId) query = query.eq('program_id', programId);
    if (startDate) query = query.gte('session_date', startDate);
    if (endDate) query = query.lte('session_date', endDate);

    return query.order('session_date', { ascending: true });
  });

  if (sessions.length === 0) {
    return {
      todayPHT,
      sessionsChecked: 0,
      insertedAbsentCount: 0,
      updatedHalfDayCount: 0,
    };
  }

  const sessionDates = [...new Set(sessions.map((s) => s.session_date))];
  const programIds = [...new Set(sessions.map((s) => s.program_id))];

  const exceptionBatches = await Promise.all(
    chunkIds(sessionDates, 150).map((dateChunk) =>
      fetchAllRows<ExceptionRow>(() => {
        let query = supabaseAdmin
          .from('attendance_exceptions')
          .select('exception_date, exception_type, program_id, trainee_id')
          .in('exception_date', dateChunk);

        if (tenantId) query = query.eq('tenant_id', tenantId);
        return query;
      })
    )
  );

  const globalExcludedDates = new Set<string>();
  const excludedByProgram = new Map<string, Set<string>>();
  const excludedTraineeByDate = new Map<string, Set<string>>();

  for (const ex of exceptionBatches.flat()) {
    const isDayExclusion =
      ex.exception_type === 'no_attendance_day' || ex.exception_type === 'holiday';

    if (ex.trainee_id) {
      if (!excludedTraineeByDate.has(ex.exception_date)) {
        excludedTraineeByDate.set(ex.exception_date, new Set<string>());
      }
      excludedTraineeByDate.get(ex.exception_date)!.add(ex.trainee_id);
      continue;
    }

    if (!isDayExclusion) continue;

    if (!ex.program_id) {
      globalExcludedDates.add(ex.exception_date);
      continue;
    }

    if (!excludedByProgram.has(ex.program_id)) {
      excludedByProgram.set(ex.program_id, new Set<string>());
    }
    excludedByProgram.get(ex.program_id)!.add(ex.exception_date);
  }

  const validSessions = sessions.filter((session) => {
    if (globalExcludedDates.has(session.session_date)) return false;
    if (excludedByProgram.get(session.program_id)?.has(session.session_date)) return false;
    return true;
  });

  if (validSessions.length === 0) {
    return {
      todayPHT,
      sessionsChecked: 0,
      insertedAbsentCount: 0,
      updatedHalfDayCount: 0,
    };
  }

  const validSessionIds = validSessions.map((s) => s.id);
  const validProgramIds = [...new Set(validSessions.map((s) => s.program_id))];

  const [enrollmentChunks, existingChunks] = await Promise.all([
    Promise.all(
      chunkIds(validProgramIds, 150).map((progChunk) =>
        fetchAllRows<EnrollmentRow>(() => {
          let query = supabaseAdmin
            .from('enrollments')
            .select('program_id, trainee_id, tenant_id')
            .in('program_id', progChunk)
            .in('status', ['enrolled', 'active']);

          if (tenantId) query = query.eq('tenant_id', tenantId);
          return query;
        })
      )
    ),
    Promise.all(
      chunkIds(validSessionIds, 100).map((sessionChunk) =>
        fetchAllRows<ExistingAttendanceRow>(() => {
          let query = supabaseAdmin
            .from('attendance')
            .select('id, session_id, trainee_id, status, morning_status, afternoon_status, submission_method')
            .in('session_id', sessionChunk);

          if (tenantId) query = query.eq('tenant_id', tenantId);
          return query;
        })
      )
    ),
  ]);

  const rawEnrollments = enrollmentChunks.flat();
  const existingRows = existingChunks.flat();

  const enrolledTraineeIds = [
    ...new Set(rawEnrollments.map((e) => e.trainee_id).filter(Boolean)),
  ];

  const activeTraineeIds = new Set<string>();
  if (enrolledTraineeIds.length > 0) {
    const traineeBatches = await Promise.all(
      chunkIds(enrolledTraineeIds, 150).map(async (idChunk) => {
        let query = supabaseAdmin
          .from('trainees')
          .select('id')
          .in('id', idChunk)
          .is('deleted_at', null);

        if (tenantId) query = query.eq('tenant_id', tenantId);

        const { data, error } = await query;
        if (error) throw error;
        return (data || []) as Array<{ id: string }>;
      })
    );

    for (const trainee of traineeBatches.flat()) {
      activeTraineeIds.add(trainee.id);
    }
  }

  const traineesByProgram = new Map<string, Set<string>>();
  for (const enrollment of rawEnrollments) {
    if (!activeTraineeIds.has(enrollment.trainee_id)) continue;
    if (!traineesByProgram.has(enrollment.program_id)) {
      traineesByProgram.set(enrollment.program_id, new Set<string>());
    }
    traineesByProgram.get(enrollment.program_id)!.add(enrollment.trainee_id);
  }

  const existingPairKeys = new Set<string>();
  const halfDayUpdates: Array<{
    id: string;
    payload: { morning_status?: 'absent'; afternoon_status?: 'absent' };
  }> = [];

  for (const row of existingRows) {
    existingPairKeys.add(`${row.session_id}:${row.trainee_id}`);

    // Rule 2: only finalize missed half-day column on self-service rows (never touch manual overrides)
    if (row.submission_method !== 'self_service') continue;
    if (row.status === 'absent' || row.status === 'excused') continue;

    const missingMorning = !row.morning_status || row.morning_status === 'pending';
    const missingAfternoon = !row.afternoon_status || row.afternoon_status === 'pending';

    if (missingMorning || missingAfternoon) {
      const payload: { morning_status?: 'absent'; afternoon_status?: 'absent' } = {};
      if (missingMorning) payload.morning_status = 'absent';
      if (missingAfternoon) payload.afternoon_status = 'absent';
      halfDayUpdates.push({ id: row.id, payload });
    }
  }

  // Rule 1: insert absent records for enrolled trainees with no morning & no afternoon attendance
  const absentInserts: Array<{
    session_id: string;
    trainee_id: string;
    tenant_id?: string;
    status: 'absent';
    morning_status: 'absent';
    afternoon_status: 'absent';
    submission_method: 'manual';
    notes: string;
  }> = [];

  for (const session of validSessions) {
    const enrolled = traineesByProgram.get(session.program_id);
    if (!enrolled || enrolled.size === 0) continue;

    const traineeExceptions = excludedTraineeByDate.get(session.session_date);

    for (const traineeId of enrolled) {
      if (existingPairKeys.has(`${session.id}:${traineeId}`)) continue;
      if (traineeExceptions?.has(traineeId)) continue;

      const resolvedTenantId = session.tenant_id || tenantId;
      absentInserts.push({
        session_id: session.id,
        trainee_id: traineeId,
        ...(resolvedTenantId ? { tenant_id: resolvedTenantId } : {}),
        status: 'absent',
        morning_status: 'absent',
        afternoon_status: 'absent',
        submission_method: 'manual',
        notes: AUTO_ABSENT_NOTE,
      });
    }
  }

  let insertedAbsentCount = 0;
  for (const batch of chunkIds(absentInserts, 100)) {
    const { error } = await supabaseAdmin
      .from('attendance')
      .upsert(batch, {
        onConflict: 'session_id,trainee_id',
        ignoreDuplicates: true,
      });
    if (error) throw error;
    insertedAbsentCount += batch.length;
  }

  let updatedHalfDayCount = 0;
  for (const update of halfDayUpdates) {
    let query = supabaseAdmin
      .from('attendance')
      .update(update.payload)
      .eq('id', update.id);

    if (tenantId) query = query.eq('tenant_id', tenantId);

    const { error } = await query;
    if (error) throw error;
    updatedHalfDayCount += 1;
  }

  return {
    todayPHT,
    sessionsChecked: validSessions.length,
    insertedAbsentCount,
    updatedHalfDayCount,
  };
}
