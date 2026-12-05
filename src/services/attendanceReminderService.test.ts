import { NextRequest } from 'next/server';

const mockFrom = jest.fn();
const mockGetCurrentWindowStatus = jest.fn();
const mockSendPushNotificationToTargets = jest.fn();
const mockLogAction = jest.fn();

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

jest.mock('@/services/attendanceService', () => ({
  attendanceService: {
    getCurrentWindowStatus: (...args: any[]) => mockGetCurrentWindowStatus(...args),
  },
}));

jest.mock('@/services/pushService', () => ({
  sendPushNotificationToTargets: (...args: any[]) => mockSendPushNotificationToTargets(...args),
}));

jest.mock('@/services/activityLogService', () => ({
  activityLogService: {
    logAction: (...args: any[]) => mockLogAction(...args),
  },
}));

jest.mock('@/lib/traineeAttendanceStatus', () => ({
  getTodayDatePHT: () => '2026-12-02',
  formatHHMM12: (hhmm: string) => hhmm,
}));

import {
  dispatchAttendanceReminders,
  __resetAttendanceReminderDedupeCacheForTests,
} from './attendanceReminderService';
import { GET } from '@/app/api/notifications/attendance-reminders/route';

function makeChain(result: any) {
  const chain: any = {
    select: jest.fn(() => chain),
    insert: jest.fn(async () => ({ data: null, error: null })),
    eq: jest.fn(() => chain),
    neq: jest.fn(() => chain),
    is: jest.fn(() => chain),
    in: jest.fn(() => chain),
    or: jest.fn(() => chain),
    not: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe('attendanceReminderService & cron GET endpoint', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const programId = '22222222-2222-4222-8222-222222222222';
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const traineeId = '44444444-4444-4444-8444-444444444444';
  const userId = '55555555-5555-4555-8555-555555555555';

  beforeEach(() => {
    jest.clearAllMocks();
    mockFrom.mockReset();
    __resetAttendanceReminderDedupeCacheForTests();
    process.env.CRON_SECRET = 'super-secret-cron-token-1234';
  });

  function setupTables(opts?: { alreadySentInAudit?: boolean; auditInserts?: any[] }) {
    const auditInserts = opts?.auditInserts ?? [];
    mockFrom.mockImplementation((table: string) => {
      if (table === 'program_sessions') {
        return makeChain({
          data: [
            {
              id: sessionId,
              program_id: programId,
              tenant_id: tenantId,
              title: 'Day 1',
              session_date: '2026-12-02',
              program: { id: programId, name: 'Welding NC II', status: 'active', deleted_at: null },
            },
          ],
          error: null,
        });
      }
      if (table === 'attendance_exceptions') {
        return makeChain({ data: [], error: null });
      }
      if (table === 'audit_logs') {
        const chain = makeChain({
          data: opts?.alreadySentInAudit ? [{ id: 'audit-1' }] : [],
          error: null,
        });
        chain.insert = jest.fn(async (payload: any) => {
          auditInserts.push(payload);
          return { data: null, error: null };
        });
        return chain;
      }
      if (table === 'enrollments') {
        return makeChain({ data: [{ trainee_id: traineeId }], error: null });
      }
      if (table === 'attendance') {
        return makeChain({ data: [], error: null });
      }
      if (table === 'trainee_notification_preferences') {
        return makeChain({ data: [], error: null });
      }
      if (table === 'trainee_accounts') {
        return makeChain({ data: [{ user_id: userId }], error: null });
      }
      if (table === 'trainees') {
        return makeChain({ data: [], error: null });
      }
      return makeChain({ data: [], error: null });
    });
  }

  it('skips closed attendance windows during automatic checks', async () => {
    setupTables();
    mockGetCurrentWindowStatus.mockResolvedValue({
      isOpen: false,
      session_label: 'morning',
      morning_open: '08:00',
      morning_close: '09:00',
    });

    const summary = await dispatchAttendanceReminders({
      onlyOpenWindows: true,
      dedupeAuto: true,
    });

    expect(summary.skippedClosedWindows).toBe(1);
    expect(summary.pushSent).toBe(0);
    expect(mockSendPushNotificationToTargets).not.toHaveBeenCalled();
  });

  it('sends once when an attendance window opens and deduplicates repeat runs', async () => {
    const auditInserts: any[] = [];
    setupTables({ auditInserts });
    mockGetCurrentWindowStatus.mockResolvedValue({
      isOpen: true,
      session_label: 'morning',
      morning_open: '08:00',
      morning_close: '09:00',
    });
    mockSendPushNotificationToTargets.mockResolvedValue({
      sent: 1,
      failed: 0,
      removed: 0,
      results: [{ success: true }],
    });

    const first = await dispatchAttendanceReminders({
      onlyOpenWindows: true,
      dedupeAuto: true,
    });

    expect(first.pushSent).toBe(1);
    expect(mockSendPushNotificationToTargets).toHaveBeenCalledTimes(1);
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0]).toMatchObject({
      tenant_id: tenantId,
      user_id: null,
      action: 'auto_attendance_reminder',
      entity_type: 'attendance_window',
      entity_id: `${programId}:2026-12-02:morning`,
    });

    // Second run inside the same open window is skipped cleanly
    const second = await dispatchAttendanceReminders({
      onlyOpenWindows: true,
      dedupeAuto: true,
    });

    expect(second.skippedAlreadySent).toBe(1);
    expect(second.pushSent).toBe(0);
    expect(mockSendPushNotificationToTargets).toHaveBeenCalledTimes(1);
  });

  it('skips when audit_logs already records a reminder from another process/cron', async () => {
    setupTables({ alreadySentInAudit: true });
    mockGetCurrentWindowStatus.mockResolvedValue({
      isOpen: true,
      session_label: 'afternoon',
      afternoon_open: '13:00',
      afternoon_close: '14:00',
    });

    const summary = await dispatchAttendanceReminders({
      onlyOpenWindows: true,
      dedupeAuto: true,
    });

    expect(summary.skippedAlreadySent).toBe(1);
    expect(mockSendPushNotificationToTargets).not.toHaveBeenCalled();
  });

  it('allows manual staff dispatch even when window is closed and ignores auto dedupe', async () => {
    setupTables({ alreadySentInAudit: true });
    mockGetCurrentWindowStatus.mockResolvedValue({
      isOpen: false,
      session_label: 'morning',
      morning_open: '08:00',
      morning_close: '09:00',
    });
    mockSendPushNotificationToTargets.mockResolvedValue({
      sent: 1,
      failed: 0,
      removed: 0,
      results: [{ success: true }],
    });

    const summary = await dispatchAttendanceReminders({
      programId,
      tenantId,
      callerUserId: 'staff-1',
      onlyOpenWindows: false,
      dedupeAuto: false,
    });

    expect(summary.pushSent).toBe(1);
    expect(mockSendPushNotificationToTargets).toHaveBeenCalledTimes(1);
    expect(mockLogAction).toHaveBeenCalledTimes(1);
  });

  it('GET /api/notifications/attendance-reminders rejects bad CRON_SECRET and allows valid header', async () => {
    const unauthorizedReq = new NextRequest(
      'https://bmdc.online/api/notifications/attendance-reminders',
      { method: 'GET' }
    );
    const unauthRes = (await GET(unauthorizedReq)) as Response;
    expect(unauthRes.status).toBe(401);

    setupTables();
    mockGetCurrentWindowStatus.mockResolvedValue({
      isOpen: true,
      session_label: 'morning',
      morning_open: '08:00',
      morning_close: '09:00',
    });
    mockSendPushNotificationToTargets.mockResolvedValue({
      sent: 1,
      failed: 0,
      removed: 0,
      results: [{ success: true }],
    });

    const okReq = new NextRequest('https://bmdc.online/api/notifications/attendance-reminders', {
      method: 'GET',
      headers: { 'x-cron-secret': 'super-secret-cron-token-1234' },
    });
    const okRes = (await GET(okReq)) as Response;
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.success).toBe(true);
    expect(body.data.pushSent).toBe(1);
  });
});
