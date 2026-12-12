import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockFrom = jest.fn();

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

jest.mock('@/services/attendanceFinalizationService', () => ({
  finalizePastAttendance: jest.fn().mockResolvedValue({
    todayPHT: '2026-12-05',
    sessionsChecked: 0,
    insertedAbsentCount: 0,
    updatedHalfDayCount: 0,
  }),
  getTodayPHT: jest.fn(() => '2026-12-05'),
}));

import { attendanceService } from '../attendanceService';

function createBuilder(result: { data: any; error: any }) {
  const builder: any = {
    select: jest.fn(() => builder),
    eq: jest.fn(() => builder),
    in: jest.fn(() => builder),
    or: jest.fn(() => builder),
    gte: jest.fn(() => builder),
    lte: jest.fn(() => builder),
    order: jest.fn(() => builder),
    limit: jest.fn(() => builder),
    maybeSingle: jest.fn(() => Promise.resolve(result)),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return builder;
}

const BASE_SCHEDULE = {
  id: 'sched-1',
  program_id: 'prog-1',
  tenant_id: 'tenant-1',
  status: 'active',
  effective_date_start: '2026-12-01',
  effective_date_end: '2026-12-31',
  morning_open: '00:00',
  morning_close: '12:00',
  morning_late_threshold: 15,
  afternoon_open: '12:00',
  afternoon_close: '23:59',
  afternoon_late_threshold: 15,
};

describe('attendanceService — holiday & non-attendance enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns null from getActiveSchedule when a global holiday exists on that date', async () => {
    mockFrom
      .mockReturnValueOnce(createBuilder({ data: [BASE_SCHEDULE], error: null }))
      .mockReturnValueOnce(
        createBuilder({
          data: [
            {
              exception_date: '2026-12-05',
              exception_type: 'holiday',
              reason: 'Founding Anniversary',
              program_id: null,
            },
          ],
          error: null,
        })
      );

    const schedule = await attendanceService.getActiveSchedule('prog-1', '2026-12-05', 'tenant-1');
    expect(schedule).toBeNull();
  });

  it('returns null from getActiveSchedule when a no_attendance_day or full-day-off override exists', async () => {
    mockFrom
      .mockReturnValueOnce(createBuilder({ data: [BASE_SCHEDULE], error: null }))
      .mockReturnValueOnce(
        createBuilder({
          data: [
            {
              exception_date: '2026-12-05',
              exception_type: 'no_attendance_day',
              reason: 'Campus Maintenance',
              program_id: 'prog-1',
            },
          ],
          error: null,
        })
      );

    expect(
      await attendanceService.getActiveSchedule('prog-1', '2026-12-05', 'tenant-1')
    ).toBeNull();

    mockFrom
      .mockReturnValueOnce(createBuilder({ data: [BASE_SCHEDULE], error: null }))
      .mockReturnValueOnce(
        createBuilder({
          data: [
            {
              exception_date: '2026-12-05',
              exception_type: 'schedule_override',
              is_full_day_off: true,
              reason: 'Special Day Off',
              program_id: 'prog-1',
            },
          ],
          error: null,
        })
      );

    expect(
      await attendanceService.getActiveSchedule('prog-1', '2026-12-05', 'tenant-1')
    ).toBeNull();
  });

  it('merges partial schedule_override times when no holiday blocks the date', async () => {
    mockFrom
      .mockReturnValueOnce(createBuilder({ data: [BASE_SCHEDULE], error: null }))
      .mockReturnValueOnce(
        createBuilder({
          data: [
            {
              exception_date: '2026-12-07',
              exception_type: 'schedule_override',
              is_full_day_off: false,
              custom_morning_open: '08:30',
              custom_morning_close: '10:30',
              program_id: 'prog-1',
            },
          ],
          error: null,
        })
      );

    const effective = await attendanceService.getActiveSchedule('prog-1', '2026-12-07', 'tenant-1');
    expect(effective).not.toBeNull();
    expect(effective?.morning_open).toBe('08:30');
    expect(effective?.morning_close).toBe('10:30');
    expect(effective?.afternoon_open).toBe('12:00');
  });

  it('returns closed window with is_non_attendance_day metadata on a holiday in getCurrentWindowStatus', async () => {
    const holidayRow = {
      exception_date: '2026-12-05',
      exception_type: 'holiday',
      reason: 'Special Non-Working Holiday',
      program_id: null,
    };
    mockFrom
      .mockReturnValueOnce(createBuilder({ data: [BASE_SCHEDULE], error: null }))
      .mockReturnValueOnce(createBuilder({ data: [holidayRow], error: null }))
      .mockReturnValueOnce(createBuilder({ data: [holidayRow], error: null }));

    const status = await attendanceService.getCurrentWindowStatus('prog-1', 'tenant-1');
    expect(status.isOpen).toBe(false);
    expect(status.is_non_attendance_day).toBe(true);
    expect(status.non_attendance_type).toBe('holiday');
    expect(status.non_attendance_reason).toBe('Special Non-Working Holiday');
  });

  it('surfaces upcoming future holidays and no_attendance_day entries in getMonthlyCalendar without querying non-existent columns', async () => {
    const enrollmentBuilder = createBuilder({
      data: [{ program_id: 'prog-1' }],
      error: null,
    });
    const attendanceBuilder = createBuilder({ data: [], error: null });
    const sessionsBuilder = createBuilder({ data: [], error: null });
    const exceptionsBuilder = createBuilder({
      data: [
        {
          exception_date: '2026-12-05',
          exception_type: 'holiday',
          reason: 'Today Holiday',
        },
        {
          exception_date: '2026-12-25',
          exception_type: 'holiday',
          reason: 'Christmas Day',
        },
        {
          exception_date: '2026-12-30',
          exception_type: 'no_attendance_day',
          reason: 'Full day off: Rizal Day',
        },
      ],
      error: null,
    });

    mockFrom
      .mockReturnValueOnce(enrollmentBuilder)
      .mockReturnValueOnce(attendanceBuilder)
      .mockReturnValueOnce(sessionsBuilder)
      .mockReturnValueOnce(exceptionsBuilder);

    const calendar = await attendanceService.getMonthlyCalendar('trainee-1', 2026, 12, 'tenant-1');

    // Schema regression guard: attendance_exceptions has no is_full_day_off column
    expect(exceptionsBuilder.select).toHaveBeenCalledWith(
      expect.not.stringContaining('is_full_day_off')
    );

    const dec5 = calendar.find((d) => d.date === '2026-12-05');
    expect(dec5?.status).toBe('holiday');
    expect(dec5?.reason).toBe('Today Holiday');

    const dec25 = calendar.find((d) => d.date === '2026-12-25');
    expect(dec25?.status).toBe('holiday');
    expect(dec25?.reason).toBe('Christmas Day');

    const dec30 = calendar.find((d) => d.date === '2026-12-30');
    expect(dec30?.status).toBe('holiday');
    expect(dec30?.reason).toBe('Full day off: Rizal Day');

    const dec26 = calendar.find((d) => d.date === '2026-12-26');
    expect(dec26?.status).toBe('future');
  });
});
