/**
 * Next.js Server Instrumentation Hook
 *
 * Runs a lightweight 5-minute automatic attendance-window reminder check on
 * always-on Node.js runtimes (Hostinger VPS / Node Web App) at zero cost.
 *
 * shortcut: in-process 5-minute timer pauses if shared hosting sleeps idle Node workers;
 * pair with a free Hostinger hPanel Cron (or cron-job.org) calling
 * GET /api/notifications/attendance-reminders with x-cron-secret (audit_logs dedupe prevents duplicates).
 */

const REMINDER_POLL_INTERVAL_MS = 5 * 60 * 1000;
const INITIAL_CHECK_DELAY_MS = 15 * 1000;

const globalForScheduler = globalThis as typeof globalThis & {
  __bmdcAttendanceReminderStarted?: boolean;
};

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NODE_ENV === 'test') return;
  if (process.env.ENABLE_ATTENDANCE_REMINDER_SCHEDULER === 'false') return;
  if (globalForScheduler.__bmdcAttendanceReminderStarted) return;

  globalForScheduler.__bmdcAttendanceReminderStarted = true;

  const { dispatchAttendanceReminders } = await import('@/services/attendanceReminderService');
  const { logger } = await import('@/utils/logger');

  const runTick = async () => {
    try {
      const result = await dispatchAttendanceReminders({
        onlyOpenWindows: true,
        dedupeAuto: true,
      });
      if (result.pushSent > 0) {
        logger.info('[ATTENDANCE_REMINDER] Auto-dispatched open-window reminders', {
          date: result.date,
          pushSent: result.pushSent,
          programsChecked: result.programsChecked,
        });
      }
    } catch (error: any) {
      logger.warn('[ATTENDANCE_REMINDER] Scheduled check failed', {
        error: error?.message || String(error),
      });
    }
  };

  const initialTimer = setTimeout(() => {
    void runTick();
  }, INITIAL_CHECK_DELAY_MS);
  initialTimer.unref?.();

  const interval = setInterval(() => {
    void runTick();
  }, REMINDER_POLL_INTERVAL_MS);
  interval.unref?.();
}
