import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds, fetchAllRows } from '@/lib/supabasePagination';
import { finalizePastAttendance, getTodayPHT } from '@/services/attendanceFinalizationService';
import { logger } from '@/utils/logger';

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'excused';

export interface AttendanceReportContext {
  tenantId: string;
  role: string;
  isSuperAdmin?: boolean;
}

export interface AttendanceReportFilters {
  startDate?: string;
  endDate?: string;
  programId?: string;
  sessionId?: string;
}

export interface AttendanceSummary {
  totalSessions: number;
  excludedSessions: number;
  activeSessions: number;
  totalExpectedRecords: number;
  totalRecordedRecords: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  unrecorded: number;
  attendanceRate: number;
  recordCoverageRate: number;
}

export interface AttendanceProgramSummary {
  programId: string;
  programName: string;
  sessions: number;
  expected: number;
  recorded: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  attendanceRate: number;
  recordCoverageRate: number;
}

export interface AttendanceSessionSummary {
  sessionId: string;
  title: string;
  sessionDate: string;
  startTime: string;
  endTime: string;
  programId: string;
  programName: string;
  expected: number;
  recorded: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  attendanceRate: number;
}

export interface AttendanceTraineeSummary {
  traineeId: string;
  traineeName: string;
  email: string;
  programId: string;
  programName: string;
  expected: number;
  recorded: number;
  present: number;
  late: number;
  absent: number;
  excused: number;
  unrecorded: number;
  attendanceRate: number;
}

export interface AttendanceTrendPoint {
  date: string;
  expected: number;
  recorded: number;
  present: number;
  absent: number;
  late: number;
  excused: number;
  attendanceRate: number;
}

export interface AttendanceReport {
  filters: AttendanceReportFilters;
  summary: AttendanceSummary;
  byProgram: AttendanceProgramSummary[];
  bySession: AttendanceSessionSummary[];
  byTrainee: AttendanceTraineeSummary[];
  trend: AttendanceTrendPoint[];
}

type SessionRow = {
  id: string;
  program_id: string;
  title: string;
  session_date: string;
  start_time: string;
  end_time: string;
  status: string;
};

type AttendanceRow = {
  session_id: string;
  trainee_id: string;
  status: AttendanceStatus;
};

type EnrollmentRow = {
  trainee_id: string;
  program_id: string;
};

type TraineeRow = {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
};

const toPercentage = (numerator: number, denominator: number): number =>
  denominator > 0 ? Number(((numerator / denominator) * 100).toFixed(2)) : 0;

export async function buildAttendanceReport(
  context: AttendanceReportContext,
  filters: AttendanceReportFilters = {}
): Promise<AttendanceReport> {
  const { startDate, endDate, programId, sessionId } = filters;
  const isSuperAdmin = context.isSuperAdmin ?? context.role === 'super_admin';
  const todayPHT = getTodayPHT();

  // Never count future sessions (> today PHT) as expected/unrecorded in attendance reports
  if (startDate && startDate > todayPHT) {
    return {
      filters: { startDate, endDate, programId, sessionId },
      summary: {
        totalSessions: 0,
        excludedSessions: 0,
        activeSessions: 0,
        totalExpectedRecords: 0,
        totalRecordedRecords: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
        unrecorded: 0,
        attendanceRate: 0,
        recordCoverageRate: 0,
      },
      byProgram: [],
      bySession: [],
      byTrainee: [],
      trend: [],
    };
  }

  const effectiveEndDate = endDate && endDate < todayPHT ? endDate : todayPHT;

  // Idempotently finalize any past sessions (< today PHT) so missed days appear as 'absent'
  try {
    await finalizePastAttendance({
      tenantId: isSuperAdmin ? undefined : context.tenantId,
      programId,
      startDate,
      endDate: effectiveEndDate,
    });
  } catch (finalizeErr: unknown) {
    logger.warn('[ATTENDANCE_REPORT] Non-fatal auto-finalization error before building report', {
      programId,
      error: finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr),
    });
  }

  const rawSessions = await fetchAllRows<SessionRow>(() => {
    let query = supabaseAdmin
      .from('program_sessions')
      .select('id, program_id, title, session_date, start_time, end_time, status');

    if (!isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    if (sessionId) query = query.eq('id', sessionId);
    if (programId) query = query.eq('program_id', programId);
    if (startDate) query = query.gte('session_date', startDate);
    query = query.lte('session_date', effectiveEndDate);

    return query
      .order('session_date', { ascending: true })
      .order('start_time', { ascending: true });
  });

  // Defensive filter ensuring future sessions (> today PHT) are never counted
  let sessions = rawSessions.filter((session) => session.session_date <= todayPHT);

  if (sessions.length === 0) {
    return {
      filters: { startDate, endDate, programId, sessionId },
      summary: {
        totalSessions: 0,
        excludedSessions: 0,
        activeSessions: 0,
        totalExpectedRecords: 0,
        totalRecordedRecords: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
        unrecorded: 0,
        attendanceRate: 0,
        recordCoverageRate: 0,
      },
      byProgram: [],
      bySession: [],
      byTrainee: [],
      trend: [],
    };
  }

  const programIds = [...new Set(sessions.map((session) => session.program_id))];

  const [programBatches, datesResult] = await Promise.all([
    Promise.all(
      chunkIds(programIds, 150).map(async (progChunk) => {
        let query = supabaseAdmin
          .from('programs')
          .select('id, name')
          .in('id', progChunk)
          .is('deleted_at', null);

        if (!isSuperAdmin) {
          query = query.eq('tenant_id', context.tenantId);
        }

        const { data, error } = await query;
        if (error) throw error;
        return (data || []) as Array<{ id: string; name: string }>;
      })
    ),
    (() => {
      let query = supabaseAdmin
        .from('attendance_exceptions')
        .select('exception_date, program_id')
        .in('exception_type', ['no_attendance_day', 'holiday']);

      if (startDate) query = query.gte('exception_date', startDate);
      query = query.lte('exception_date', effectiveEndDate);
      if (!isSuperAdmin) {
        query = query.eq('tenant_id', context.tenantId);
      }

      return query;
    })(),
  ]);

  if (datesResult.error) throw datesResult.error;

  const programNameById = new Map<string, string>(
    programBatches.flat().map((program) => [program.id, program.name])
  );

  // Exclude sessions belonging to soft-deleted programs
  sessions = sessions.filter((session) => programNameById.has(session.program_id));

  const globalExcludedDates = new Set<string>();
  const excludedByProgram = new Map<string, Set<string>>();

  for (const row of datesResult.data || []) {
    const date = row.exception_date as string;
    const rowProgramId = row.program_id as string | null;

    if (!rowProgramId) {
      globalExcludedDates.add(date);
      continue;
    }

    if (!excludedByProgram.has(rowProgramId)) {
      excludedByProgram.set(rowProgramId, new Set<string>());
    }
    excludedByProgram.get(rowProgramId)?.add(date);
  }

  const validSessions = sessions.filter((session) => {
    if (globalExcludedDates.has(session.session_date)) return false;
    const programDates = excludedByProgram.get(session.program_id);
    if (programDates?.has(session.session_date)) return false;
    return true;
  });

  const excludedSessions = sessions.length - validSessions.length;

  if (validSessions.length === 0) {
    return {
      filters: { startDate, endDate, programId, sessionId },
      summary: {
        totalSessions: sessions.length,
        excludedSessions,
        activeSessions: 0,
        totalExpectedRecords: 0,
        totalRecordedRecords: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
        unrecorded: 0,
        attendanceRate: 0,
        recordCoverageRate: 0,
      },
      byProgram: [],
      bySession: [],
      byTrainee: [],
      trend: [],
    };
  }

  const validSessionIds = validSessions.map((session) => session.id);
  const validProgramIds = [...new Set(validSessions.map((session) => session.program_id))];

  const [attendanceChunks, enrollmentChunks] = await Promise.all([
    Promise.all(
      chunkIds(validSessionIds, 100).map((sessionChunk) =>
        fetchAllRows<AttendanceRow>(() => {
          let query = supabaseAdmin
            .from('attendance')
            .select('session_id, trainee_id, status')
            .in('session_id', sessionChunk);
          if (!isSuperAdmin) {
            query = query.eq('tenant_id', context.tenantId);
          }
          return query;
        })
      )
    ),
    Promise.all(
      chunkIds(validProgramIds, 150).map((progChunk) =>
        fetchAllRows<EnrollmentRow>(() => {
          let query = supabaseAdmin
            .from('enrollments')
            .select('trainee_id, program_id')
            .in('program_id', progChunk)
            .in('status', ['enrolled', 'active', 'completed']);
          if (!isSuperAdmin) {
            query = query.eq('tenant_id', context.tenantId);
          }
          return query;
        })
      )
    ),
  ]);

  const attendanceRows = attendanceChunks.flat();
  const rawEnrollments = enrollmentChunks.flat();

  const enrolledTraineeIds = [
    ...new Set(rawEnrollments.map((enrollment) => enrollment.trainee_id).filter(Boolean)),
  ];

  const traineeBatches = await Promise.all(
    chunkIds(enrolledTraineeIds, 150).map(async (idChunk) => {
      let query = supabaseAdmin
        .from('trainees')
        .select('id, first_name, last_name, email')
        .in('id', idChunk)
        .is('deleted_at', null);

      if (!isSuperAdmin) {
        query = query.eq('tenant_id', context.tenantId);
      }

      const { data, error } = await query;
      if (error) throw error;
      return (data || []) as TraineeRow[];
    })
  );

  const traineeById = new Map<string, { name: string; email: string }>();
  for (const trainee of traineeBatches.flat()) {
    const name = [trainee.first_name, trainee.last_name].filter(Boolean).join(' ').trim();
    traineeById.set(trainee.id, {
      name: name || trainee.email || 'Unnamed Trainee',
      email: trainee.email || '',
    });
  }

  // Keep unique (program_id, trainee_id) pairs belonging to non-deleted trainees
  const seenEnrollmentKeys = new Set<string>();
  const enrollmentRows: EnrollmentRow[] = [];
  for (const enrollment of rawEnrollments) {
    if (!traineeById.has(enrollment.trainee_id)) continue;
    const key = `${enrollment.program_id}:${enrollment.trainee_id}`;
    if (seenEnrollmentKeys.has(key)) continue;
    seenEnrollmentKeys.add(key);
    enrollmentRows.push(enrollment);
  }

  const activeTraineesByProgram = enrollmentRows.reduce((acc, enrollment) => {
    acc[enrollment.program_id] = (acc[enrollment.program_id] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const sessionsByProgram = validSessions.reduce((acc, session) => {
    acc[session.program_id] = (acc[session.program_id] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const sessionProgramById = new Map<string, string>(
    validSessions.map((session) => [session.id, session.program_id])
  );

  const totalExpectedRecords = Object.entries(sessionsByProgram).reduce(
    (sum, [pid, sessionCount]) => sum + sessionCount * (activeTraineesByProgram[pid] || 0),
    0
  );

  const statusTotals = attendanceRows.reduce(
    (acc, row) => {
      acc[row.status] = (acc[row.status] || 0) + 1;
      return acc;
    },
    { present: 0, absent: 0, late: 0, excused: 0 } as Record<AttendanceStatus, number>
  );

  const totalRecordedRecords = attendanceRows.length;
  const unrecorded = Math.max(0, totalExpectedRecords - totalRecordedRecords);
  const attendedCount = statusTotals.present + statusTotals.late + statusTotals.excused;

  const attendanceRate = toPercentage(attendedCount, totalExpectedRecords);
  const recordCoverageRate = toPercentage(totalRecordedRecords, totalExpectedRecords);

  const attendanceBySession = new Map<string, AttendanceRow[]>();
  const traineeStatusByProgramTrainee = new Map<
    string,
    { present: number; late: number; absent: number; excused: number }
  >();

  for (const row of attendanceRows) {
    const list = attendanceBySession.get(row.session_id) || [];
    list.push(row);
    attendanceBySession.set(row.session_id, list);

    const pid = sessionProgramById.get(row.session_id);
    if (!pid) continue;
    const key = `${pid}:${row.trainee_id}`;
    const counts = traineeStatusByProgramTrainee.get(key) || {
      present: 0,
      late: 0,
      absent: 0,
      excused: 0,
    };
    counts[row.status] += 1;
    traineeStatusByProgramTrainee.set(key, counts);
  }

  const bySession: AttendanceSessionSummary[] = validSessions.map((session) => {
    const sessionRows = attendanceBySession.get(session.id) || [];
    const expected = activeTraineesByProgram[session.program_id] || 0;

    let present = 0;
    let absent = 0;
    let late = 0;
    let excused = 0;
    for (const row of sessionRows) {
      if (row.status === 'present') present += 1;
      else if (row.status === 'absent') absent += 1;
      else if (row.status === 'late') late += 1;
      else if (row.status === 'excused') excused += 1;
    }

    return {
      sessionId: session.id,
      title: session.title,
      sessionDate: session.session_date,
      startTime: session.start_time,
      endTime: session.end_time,
      programId: session.program_id,
      programName: programNameById.get(session.program_id) || 'Unknown Program',
      expected,
      recorded: sessionRows.length,
      present,
      absent,
      late,
      excused,
      attendanceRate: toPercentage(present + late + excused, expected),
    };
  });

  const byProgramMap: Record<
    string,
    {
      programId: string;
      programName: string;
      sessions: number;
      expected: number;
      recorded: number;
      present: number;
      absent: number;
      late: number;
      excused: number;
    }
  > = {};

  for (const row of bySession) {
    if (!byProgramMap[row.programId]) {
      byProgramMap[row.programId] = {
        programId: row.programId,
        programName: row.programName,
        sessions: 0,
        expected: 0,
        recorded: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
      };
    }

    const bucket = byProgramMap[row.programId];
    bucket.sessions += 1;
    bucket.expected += row.expected;
    bucket.recorded += row.recorded;
    bucket.present += row.present;
    bucket.absent += row.absent;
    bucket.late += row.late;
    bucket.excused += row.excused;
  }

  const byProgram: AttendanceProgramSummary[] = Object.values(byProgramMap).map((entry) => {
    const attended = entry.present + entry.late + entry.excused;
    return {
      ...entry,
      attendanceRate: toPercentage(attended, entry.expected),
      recordCoverageRate: toPercentage(entry.recorded, entry.expected),
    };
  });

  const byTrainee: AttendanceTraineeSummary[] = enrollmentRows
    .map((enrollment) => {
      const trainee = traineeById.get(enrollment.trainee_id)!;
      const expected = sessionsByProgram[enrollment.program_id] || 0;
      const key = `${enrollment.program_id}:${enrollment.trainee_id}`;
      const counts = traineeStatusByProgramTrainee.get(key) || {
        present: 0,
        late: 0,
        absent: 0,
        excused: 0,
      };
      const recorded = counts.present + counts.late + counts.absent + counts.excused;
      const traineeUnrecorded = Math.max(0, expected - recorded);
      const attended = counts.present + counts.late + counts.excused;

      return {
        traineeId: enrollment.trainee_id,
        traineeName: trainee.name,
        email: trainee.email,
        programId: enrollment.program_id,
        programName: programNameById.get(enrollment.program_id) || 'Unknown Program',
        expected,
        recorded,
        present: counts.present,
        late: counts.late,
        absent: counts.absent,
        excused: counts.excused,
        unrecorded: traineeUnrecorded,
        attendanceRate: toPercentage(attended, expected),
      };
    })
    .sort((a, b) => {
      const byProg = a.programName.localeCompare(b.programName);
      return byProg !== 0 ? byProg : a.traineeName.localeCompare(b.traineeName);
    });

  const trendMap: Record<
    string,
    {
      expected: number;
      recorded: number;
      present: number;
      absent: number;
      late: number;
      excused: number;
    }
  > = {};

  for (const row of bySession) {
    if (!trendMap[row.sessionDate]) {
      trendMap[row.sessionDate] = {
        expected: 0,
        recorded: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
      };
    }

    trendMap[row.sessionDate].expected += row.expected;
    trendMap[row.sessionDate].recorded += row.recorded;
    trendMap[row.sessionDate].present += row.present;
    trendMap[row.sessionDate].absent += row.absent;
    trendMap[row.sessionDate].late += row.late;
    trendMap[row.sessionDate].excused += row.excused;
  }

  const trend: AttendanceTrendPoint[] = Object.entries(trendMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, values]) => {
      const attended = values.present + values.late + values.excused;
      return {
        date,
        ...values,
        attendanceRate: toPercentage(attended, values.expected),
      };
    });

  return {
    filters: { startDate, endDate, programId, sessionId },
    summary: {
      totalSessions: sessions.length,
      excludedSessions,
      activeSessions: validSessions.length,
      totalExpectedRecords,
      totalRecordedRecords,
      present: statusTotals.present,
      absent: statusTotals.absent,
      late: statusTotals.late,
      excused: statusTotals.excused,
      unrecorded,
      attendanceRate,
      recordCoverageRate,
    },
    byProgram,
    bySession,
    byTrainee,
    trend,
  };
}
