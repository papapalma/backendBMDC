import { NextRequest } from 'next/server';
import {
  AUTO_ABSENT_NOTE,
  finalizePastAttendance,
  getTodayPHT,
} from '@/services/attendanceFinalizationService';
import { attendanceService } from '@/services/attendanceService';
import { POST as postCronFinalize } from '@/app/api/cron/finalize-attendance/route';
import { supabaseAdmin } from '@/lib/supabase-admin';

jest.mock('@/lib/supabase-admin');
jest.mock('@/middleware/errorHandler', () => ({
  withErrorHandler: (handler: Function) => handler,
}));

function makeChain(result: { data?: any; error?: any } = { data: [], error: null }) {
  const chain: any = {
    select: jest.fn(() => chain),
    eq: jest.fn(() => chain),
    in: jest.fn(() => chain),
    is: jest.fn(() => chain),
    lt: jest.fn(() => chain),
    lte: jest.fn(() => chain),
    gte: jest.fn(() => chain),
    order: jest.fn(() => chain),
    range: jest.fn(() => Promise.resolve(result)),
    maybeSingle: jest.fn(() => Promise.resolve(result)),
    single: jest.fn(() => Promise.resolve(result)),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe('Post-midnight PHT attendance finalization', () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it('computes today in Philippine Time (UTC+8) accurately across UTC midnight boundary', () => {
    // 2026-12-01 16:30:00 UTC === 2026-12-02 00:30:00 PHT (past midnight in PHT)
    const utcEvening = new Date('2026-12-01T16:30:00.000Z');
    expect(getTodayPHT(utcEvening)).toBe('2026-12-02');

    // 2026-12-01 15:59:59 UTC === 2026-12-01 23:59:59 PHT (still Dec 1 in PHT)
    const beforeMidnightPHT = new Date('2026-12-01T15:59:59.000Z');
    expect(getTodayPHT(beforeMidnightPHT)).toBe('2026-12-01');
  });

  it('auto-marks missed past sessions absent, finalizes missed half-day on self_service, and never touches manual overrides or holidays', async () => {
    const upsertSpy = jest.fn().mockResolvedValue({ error: null });
    const updateCalls: Array<{ payload: any; id?: string }> = [];

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'program_sessions') {
        return makeChain({
          data: [
            { id: 'sess-dec1', program_id: 'prog-1', session_date: '2026-12-01', tenant_id: 'tenant-1' },
            { id: 'sess-holiday', program_id: 'prog-1', session_date: '2026-11-30', tenant_id: 'tenant-1' },
          ],
          error: null,
        });
      }

      if (table === 'attendance_exceptions') {
        return makeChain({
          data: [
            {
              exception_date: '2026-11-30',
              exception_type: 'holiday',
              program_id: null,
              trainee_id: null,
            },
            {
              exception_date: '2026-12-01',
              exception_type: 'excused_absence',
              program_id: 'prog-1',
              trainee_id: 'tr-excused-ex',
            },
          ],
          error: null,
        });
      }

      if (table === 'enrollments') {
        return makeChain({
          data: [
            { program_id: 'prog-1', trainee_id: 'tr-missed-all', tenant_id: 'tenant-1' },
            { program_id: 'prog-1', trainee_id: 'tr-morning-only', tenant_id: 'tenant-1' },
            { program_id: 'prog-1', trainee_id: 'tr-manual-override', tenant_id: 'tenant-1' },
            { program_id: 'prog-1', trainee_id: 'tr-excused-ex', tenant_id: 'tenant-1' },
          ],
          error: null,
        });
      }

      if (table === 'trainees') {
        return makeChain({
          data: [
            { id: 'tr-missed-all' },
            { id: 'tr-morning-only' },
            { id: 'tr-manual-override' },
            { id: 'tr-excused-ex' },
          ],
          error: null,
        });
      }

      if (table === 'attendance') {
        const base = makeChain({
          data: [
            {
              id: 'att-halfday',
              session_id: 'sess-dec1',
              trainee_id: 'tr-morning-only',
              status: 'present',
              morning_status: 'present',
              afternoon_status: 'pending',
              submission_method: 'self_service',
            },
            {
              id: 'att-manual',
              session_id: 'sess-dec1',
              trainee_id: 'tr-manual-override',
              status: 'excused',
              morning_status: null,
              afternoon_status: null,
              submission_method: 'manual',
            },
          ],
          error: null,
        });
        base.upsert = upsertSpy;
        base.update = jest.fn((payload: any) => {
          const entry: { payload: any; id?: string } = { payload };
          updateCalls.push(entry);
          const updateChain: any = {
            eq: jest.fn((col: string, val: string) => {
              if (col === 'id') entry.id = val;
              return updateChain;
            }),
            then: (resolve: any, reject: any) =>
              Promise.resolve({ error: null }).then(resolve, reject),
          };
          return updateChain;
        });
        return base;
      }

      throw new Error(`Unexpected table: ${table}`);
    });

    const result = await finalizePastAttendance({
      tenantId: 'tenant-1',
      programId: 'prog-1',
      now: new Date('2026-12-02T01:00:00.000Z'), // 09:00 PHT on Dec 2
    });

    expect(result).toEqual({
      todayPHT: '2026-12-02',
      sessionsChecked: 1, // sess-holiday skipped
      insertedAbsentCount: 1, // only tr-missed-all
      updatedHalfDayCount: 1, // only tr-morning-only
    });

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledWith(
      [
        {
          session_id: 'sess-dec1',
          trainee_id: 'tr-missed-all',
          tenant_id: 'tenant-1',
          status: 'absent',
          morning_status: 'absent',
          afternoon_status: 'absent',
          submission_method: 'manual',
          notes: AUTO_ABSENT_NOTE,
        },
      ],
      { onConflict: 'session_id,trainee_id', ignoreDuplicates: true }
    );

    // Only the self_service morning-only record's afternoon_status is updated; manual override is untouched
    expect(updateCalls).toEqual([
      {
        id: 'att-halfday',
        payload: { afternoon_status: 'absent' },
      },
    ]);
  });

  it('staff/admin markAttendance override sets submission_method=manual and handles excused without violating half-day constraints', async () => {
    const upsertPayloads: any[] = [];

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table !== 'attendance') throw new Error(`Unexpected table: ${table}`);
      const chain = makeChain({
        data: {
          id: 'att-1',
          morning_time_in: null,
          afternoon_time_out: null,
          submission_method: 'manual',
        },
        error: null,
      });
      chain.upsert = jest.fn((payload: any) => {
        upsertPayloads.push(payload);
        return makeChain({ data: { id: 'att-1', ...payload }, error: null });
      });
      return chain;
    });

    await attendanceService.markAttendance({
      session_id: 'sess-1',
      trainee_id: 'tr-1',
      status: 'present',
      notes: 'Manual override by staff',
      tenant_id: 'tenant-1',
    });

    await attendanceService.markAttendance({
      session_id: 'sess-1',
      trainee_id: 'tr-2',
      status: 'excused',
      notes: 'Medical certificate submitted',
      tenant_id: 'tenant-1',
    });

    expect(upsertPayloads[0]).toMatchObject({
      status: 'present',
      submission_method: 'manual',
      morning_status: 'present',
      afternoon_status: 'present',
    });

    expect(upsertPayloads[1]).toMatchObject({
      status: 'excused',
      submission_method: 'manual',
      morning_status: null,
      afternoon_status: null,
    });
  });

  it('POST /api/cron/finalize-attendance enforces CRON_SECRET and returns 200 on valid Bearer token', async () => {
    delete process.env.CRON_SECRET;
    const unconfiguredReq = {
      url: 'http://localhost:3003/api/cron/finalize-attendance',
      headers: new Headers(),
      text: async () => '',
    } as unknown as NextRequest;
    const unconfiguredRes = await postCronFinalize(unconfiguredReq);
    expect(unconfiguredRes.status).toBe(503);

    process.env.CRON_SECRET = 'super-secret-cron-token';
    const badReq = {
      url: 'http://localhost:3003/api/cron/finalize-attendance',
      headers: new Headers({ authorization: 'Bearer wrong-token' }),
      text: async () => '',
    } as unknown as NextRequest;
    const badRes = await postCronFinalize(badReq);
    expect(badRes.status).toBe(401);

    (supabaseAdmin.from as jest.Mock).mockImplementation(() => makeChain({ data: [], error: null }));

    const okReq = {
      url: 'http://localhost:3003/api/cron/finalize-attendance',
      headers: new Headers({ authorization: 'Bearer super-secret-cron-token' }),
      text: async () => JSON.stringify({ tenantId: 'tenant-1' }),
    } as unknown as NextRequest;
    const okRes = await postCronFinalize(okReq);
    const body = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      sessionsChecked: 0,
      insertedAbsentCount: 0,
      updatedHalfDayCount: 0,
    });
  });
});
