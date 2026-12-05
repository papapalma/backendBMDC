/**
 * Attendance Window Reminder Dispatcher
 *
 * Shared by:
 *   - POST /api/notifications/attendance-reminders (manual staff trigger or cron)
 *   - GET  /api/notifications/attendance-reminders (free Hostinger / cron-job.org cron)
 *   - src/instrumentation.ts (in-process 5-minute Node.js scheduler)
 *
 * Deduplicates automatic reminders once per (program, PHT date, morning/afternoon slot)
 * using the existing `audit_logs` table (no schema migration required).
 */

import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds } from '@/lib/supabasePagination';
import { attendanceService } from '@/services/attendanceService';
import { sendPushNotificationToTargets } from '@/services/pushService';
import { activityLogService } from '@/services/activityLogService';
import { getTodayDatePHT, formatHHMM12 } from '@/lib/traineeAttendanceStatus';
import { logger } from '@/utils/logger';

export const AUTO_REMINDER_ACTION = 'auto_attendance_reminder';
export const AUTO_REMINDER_ENTITY_TYPE = 'attendance_window';

export interface AttendanceReminderOptions {
  programId?: string;
  tenantId?: string;
  sessionLabel?: 'morning' | 'afternoon';
  callerUserId?: string;
  onlyOpenWindows?: boolean;
  dedupeAuto?: boolean;
}

export interface AttendanceReminderProgramSummary {
  programId: string;
  programName: string;
  sessionLabel: 'morning' | 'afternoon';
  pendingTrainees: number;
  pushSent: number;
}

export interface AttendanceReminderSummary {
  date: string;
  foundSessions: number;
  programsChecked: number;
  skippedClosedWindows: number;
  skippedAlreadySent: number;
  pendingTrainees: number;
  pushSent: number;
  pushFailed: number;
  pushRemoved: number;
  programs: AttendanceReminderProgramSummary[];
}

const inFlightDedupeKeys = new Set<string>();
const memorySentKeys = new Set<string>();

function pruneMemorySentKeys(today: string): void {
  for (const key of memorySentKeys) {
    if (!key.includes(`:${today}:`)) {
      memorySentKeys.delete(key);
    }
  }
}

export function __resetAttendanceReminderDedupeCacheForTests(): void {
  inFlightDedupeKeys.clear();
  memorySentKeys.clear();
}

async function hasAutoReminderBeenSent(dedupeKey: string): Promise<boolean> {
  if (memorySentKeys.has(dedupeKey)) {
    return true;
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('audit_logs')
      .select('id')
      .eq('action', AUTO_REMINDER_ACTION)
      .eq('entity_type', AUTO_REMINDER_ENTITY_TYPE)
      .eq('entity_id', dedupeKey)
      .limit(1);

    if (error) {
      logger.warn('[ATTENDANCE_REMINDER] Failed checking dedupe state in audit_logs', {
        dedupeKey,
        error: error.message,
      });
      return false;
    }

    if (data && data.length > 0) {
      memorySentKeys.add(dedupeKey);
      return true;
    }
    return false;
  } catch (err: any) {
    logger.warn('[ATTENDANCE_REMINDER] Exception checking dedupe state', {
      dedupeKey,
      error: err?.message,
    });
    return false;
  }
}

async function recordAutoReminderSent(params: {
  tenantId: string;
  dedupeKey: string;
  date: string;
  programId: string;
  sessionLabel: 'morning' | 'afternoon';
  pendingTrainees: number;
  pushSent: number;
}): Promise<void> {
  memorySentKeys.add(params.dedupeKey);
  try {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      tenant_id: params.tenantId,
      user_id: null,
      action: AUTO_REMINDER_ACTION,
      entity_type: AUTO_REMINDER_ENTITY_TYPE,
      entity_id: params.dedupeKey,
      details: {
        date: params.date,
        programId: params.programId,
        sessionLabel: params.sessionLabel,
        pendingTrainees: params.pendingTrainees,
        pushSent: params.pushSent,
      },
    });
    if (error) {
      logger.warn('[ATTENDANCE_REMINDER] Failed recording dedupe marker in audit_logs', {
        dedupeKey: params.dedupeKey,
        error: error.message,
      });
    }
  } catch (err: any) {
    logger.warn('[ATTENDANCE_REMINDER] Exception recording dedupe marker', {
      dedupeKey: params.dedupeKey,
      error: err?.message,
    });
  }
}

export async function dispatchAttendanceReminders(
  options: AttendanceReminderOptions = {}
): Promise<AttendanceReminderSummary> {
  const today = getTodayDatePHT();
  pruneMemorySentKeys(today);

  let sessionQuery = supabaseAdmin
    .from('program_sessions')
    .select(
      'id, program_id, tenant_id, title, session_date, program:programs!inner(id, name, status, deleted_at)'
    )
    .eq('session_date', today)
    .neq('status', 'cancelled')
    .is('program.deleted_at', null);

  if (options.programId) {
    sessionQuery = sessionQuery.eq('program_id', options.programId);
  }
  if (options.tenantId) {
    sessionQuery = sessionQuery.eq('tenant_id', options.tenantId);
  }

  const { data: todaySessions, error: sessErr } = await sessionQuery;
  if (sessErr) throw sessErr;

  if (!todaySessions || todaySessions.length === 0) {
    return {
      date: today,
      foundSessions: 0,
      programsChecked: 0,
      skippedClosedWindows: 0,
      skippedAlreadySent: 0,
      pendingTrainees: 0,
      pushSent: 0,
      pushFailed: 0,
      pushRemoved: 0,
      programs: [],
    };
  }

  let totalPending = 0;
  let totalPushSent = 0;
  let totalPushFailed = 0;
  let totalPushRemoved = 0;
  let programsProcessed = 0;
  let skippedClosedWindows = 0;
  let skippedAlreadySent = 0;
  const programSummaries: AttendanceReminderProgramSummary[] = [];

  for (const session of todaySessions as any[]) {
    const programId = session.program_id as string;
    const tenantId = session.tenant_id as string;
    const programName = session.program?.name || 'Training Program';

    // Skip if today is a global or program-specific non-attendance exception
    const { data: exceptions } = await supabaseAdmin
      .from('attendance_exceptions')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('exception_date', today)
      .in('exception_type', ['no_attendance_day', 'holiday'])
      .or(`program_id.is.null,program_id.eq.${programId}`)
      .limit(1);

    if (exceptions && exceptions.length > 0) {
      continue;
    }

    // Determine morning vs afternoon slot
    const windowStatus = await attendanceService
      .getCurrentWindowStatus(programId, tenantId)
      .catch(() => null);

    if (options.onlyOpenWindows && (!windowStatus?.isOpen || !windowStatus.session_label)) {
      skippedClosedWindows++;
      continue;
    }

    const resolvedSlot: 'morning' | 'afternoon' =
      options.sessionLabel ||
      windowStatus?.session_label ||
      (new Date().getUTCHours() + 8 >= 12 ? 'afternoon' : 'morning');

    const dedupeKey = `${programId}:${today}:${resolvedSlot}`;
    if (options.dedupeAuto) {
      if (inFlightDedupeKeys.has(dedupeKey)) {
        skippedAlreadySent++;
        continue;
      }
      inFlightDedupeKeys.add(dedupeKey);
    }

    try {
      if (options.dedupeAuto && (await hasAutoReminderBeenSent(dedupeKey))) {
        skippedAlreadySent++;
        continue;
      }

      // Fetch active enrolled trainees for this program
      const { data: enrollments, error: enrollErr } = await supabaseAdmin
        .from('enrollments')
        .select('trainee_id')
        .eq('program_id', programId)
        .eq('tenant_id', tenantId)
        .in('status', ['enrolled', 'active']);

      if (enrollErr) throw enrollErr;
      const enrolledTraineeIds = Array.from(
        new Set((enrollments || []).map((e: any) => e.trainee_id).filter(Boolean))
      ) as string[];

      if (enrolledTraineeIds.length === 0) continue;

      // Fetch today's existing attendance rows for this session
      const { data: attRows, error: attErr } = await supabaseAdmin
        .from('attendance')
        .select(
          'trainee_id, status, morning_status, afternoon_status, morning_time_in, afternoon_time_out'
        )
        .eq('session_id', session.id);

      if (attErr) throw attErr;

      const doneSet = new Set<string>();
      for (const r of attRows || []) {
        if (r.status === 'excused') {
          doneSet.add(r.trainee_id);
          continue;
        }
        const morningOk =
          r.morning_status === 'present' ||
          r.morning_status === 'late' ||
          Boolean(r.morning_time_in);
        const afternoonOk =
          r.afternoon_status === 'present' ||
          r.afternoon_status === 'late' ||
          Boolean(r.afternoon_time_out);
        if (resolvedSlot === 'morning' && morningOk) doneSet.add(r.trainee_id);
        if (resolvedSlot === 'afternoon' && afternoonOk) doneSet.add(r.trainee_id);
      }

      const pendingTraineeIds = enrolledTraineeIds.filter((tid) => !doneSet.has(tid));
      programsProcessed++;

      if (pendingTraineeIds.length === 0) {
        programSummaries.push({
          programId,
          programName,
          sessionLabel: resolvedSlot,
          pendingTrainees: 0,
          pushSent: 0,
        });
        continue;
      }

      // Respect per-trainee notification opt-out preferences (chunked to avoid HTTP 414)
      const prefBatches = await Promise.all(
        chunkIds(pendingTraineeIds, 150).map(async (traineeChunk) => {
          const { data } = await supabaseAdmin
            .from('trainee_notification_preferences')
            .select('trainee_id, push_enabled, event_reminders')
            .eq('tenant_id', tenantId)
            .in('trainee_id', traineeChunk);
          return data || [];
        })
      );
      const prefsRows = prefBatches.flat();

      const optedOutSet = new Set<string>();
      for (const pref of prefsRows) {
        if (pref.push_enabled === false || pref.event_reminders === false) {
          optedOutSet.add(pref.trainee_id);
        }
      }

      const eligibleTraineeIds = pendingTraineeIds.filter((tid) => !optedOutSet.has(tid));
      totalPending += pendingTraineeIds.length;

      if (eligibleTraineeIds.length === 0) {
        programSummaries.push({
          programId,
          programName,
          sessionLabel: resolvedSlot,
          pendingTrainees: pendingTraineeIds.length,
          pushSent: 0,
        });
        continue;
      }

      // Resolve linked user_ids in chunks so push_subscriptions matches whether registered by user_id or trainee_id
      const eligibleChunks = chunkIds(eligibleTraineeIds, 150);
      const [accountBatches, traineeBatches] = await Promise.all([
        Promise.all(
          eligibleChunks.map(async (traineeChunk) => {
            const { data } = await supabaseAdmin
              .from('trainee_accounts')
              .select('user_id')
              .in('trainee_id', traineeChunk);
            return data || [];
          })
        ),
        Promise.all(
          eligibleChunks.map(async (traineeChunk) => {
            const { data } = await supabaseAdmin
              .from('trainees')
              .select('user_id')
              .in('id', traineeChunk)
              .not('user_id', 'is', null);
            return data || [];
          })
        ),
      ]);

      const userIds = Array.from(
        new Set(
          [
            ...accountBatches.flat().map((a: any) => a.user_id),
            ...traineeBatches.flat().map((t: any) => t.user_id),
          ].filter(Boolean)
        )
      ) as string[];

      const slotCapitalized = resolvedSlot === 'morning' ? 'Morning' : 'Afternoon';
      const openTime =
        resolvedSlot === 'morning' ? windowStatus?.morning_open : windowStatus?.afternoon_open;
      const closeTime =
        resolvedSlot === 'morning' ? windowStatus?.morning_close : windowStatus?.afternoon_close;
      const timeSuffix =
        openTime && closeTime ? ` (${formatHHMM12(openTime)} – ${formatHHMM12(closeTime)})` : '';

      const pushResult = await sendPushNotificationToTargets(
        tenantId,
        { userIds, traineeIds: eligibleTraineeIds },
        {
          title: `${slotCapitalized} Attendance Reminder`,
          body: `Don't forget to submit your ${resolvedSlot} attendance for ${programName}${timeSuffix}.`,
          tag: `attendance-reminder-${today}-${resolvedSlot}`,
          url: '/trainee/attendance',
          data: {
            type: 'attendance-reminder',
            programId,
            sessionId: session.id,
            date: today,
            sessionLabel: resolvedSlot,
          },
        }
      );

      totalPushSent += pushResult.sent;
      totalPushFailed += pushResult.failed;
      totalPushRemoved += pushResult.removed;

      if (options.dedupeAuto) {
        await recordAutoReminderSent({
          tenantId,
          dedupeKey,
          date: today,
          programId,
          sessionLabel: resolvedSlot,
          pendingTrainees: pendingTraineeIds.length,
          pushSent: pushResult.sent,
        });
      }

      programSummaries.push({
        programId,
        programName,
        sessionLabel: resolvedSlot,
        pendingTrainees: pendingTraineeIds.length,
        pushSent: pushResult.sent,
      });

      if (options.callerUserId) {
        await activityLogService.logAction(
          options.callerUserId,
          'send_attendance_reminder',
          'program',
          programId,
          {
            date: today,
            sessionLabel: resolvedSlot,
            pendingTrainees: pendingTraineeIds.length,
            pushSent: pushResult.sent,
          },
          undefined,
          tenantId
        );
      }
    } finally {
      if (options.dedupeAuto) {
        inFlightDedupeKeys.delete(dedupeKey);
      }
    }
  }

  return {
    date: today,
    foundSessions: todaySessions.length,
    programsChecked: programsProcessed,
    skippedClosedWindows,
    skippedAlreadySent,
    pendingTrainees: totalPending,
    pushSent: totalPushSent,
    pushFailed: totalPushFailed,
    pushRemoved: totalPushRemoved,
    programs: programSummaries,
  };
}
