import { NextRequest } from 'next/server';
import { buildAttendanceReport } from '@/services/attendanceReportService';
import { buildSimplePdf } from '@/utils/export';
import { GET as getAttendanceReport } from '@/app/api/reports/attendance/route';
import { GET as getTraineesReport } from '@/app/api/reports/trainees/route';
import { GET as getReportCsv } from '@/app/api/reports/[type]/csv/route';
import { GET as getReportPdf } from '@/app/api/reports/[type]/pdf/route';
import { requireRoleAsync } from '@/middleware/auth';
import { requireTenantContext } from '@/middleware/tenantContext';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { itemService } from '@/services/itemService';
import { lendingService } from '@/services/lendingService';
import { traineeService } from '@/services/traineeService';
import { programService } from '@/services/programService';

jest.mock('@/middleware/auth');
jest.mock('@/middleware/tenantContext');
jest.mock('@/lib/supabase-admin');
jest.mock('@/services/itemService');
jest.mock('@/services/lendingService');
jest.mock('@/services/traineeService');
jest.mock('@/services/programService');
jest.mock('@/middleware/errorHandler', () => ({
  withErrorHandler: (handler: Function) => handler,
}));

function createChainableQuery(
  result: { data: any; error: any },
  spies?: {
    eq?: jest.Mock;
    in?: jest.Mock;
    is?: jest.Mock;
    gte?: jest.Mock;
    lte?: jest.Mock;
    lt?: jest.Mock;
  }
) {
  const chain: any = {
    select: jest.fn(() => chain),
    eq: jest.fn((...args: any[]) => {
      spies?.eq?.(...args);
      return chain;
    }),
    in: jest.fn((...args: any[]) => {
      spies?.in?.(...args);
      return chain;
    }),
    is: jest.fn((...args: any[]) => {
      spies?.is?.(...args);
      return chain;
    }),
    gte: jest.fn((...args: any[]) => {
      spies?.gte?.(...args);
      return chain;
    }),
    lte: jest.fn((...args: any[]) => {
      spies?.lte?.(...args);
      return chain;
    }),
    lt: jest.fn((...args: any[]) => {
      spies?.lt?.(...args);
      return chain;
    }),
    order: jest.fn(() => chain),
    range: jest.fn(() => Promise.resolve(result)),
    upsert: jest.fn(() => Promise.resolve({ error: null })),
    update: jest.fn(() => chain),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function mockStandardAttendanceTables(options?: {
  sessions?: any[];
  programs?: any[];
  exceptions?: any[];
  attendance?: any[];
  enrollments?: any[];
  trainees?: any[];
  sessionEqSpy?: jest.Mock;
}) {
  const sessions = options?.sessions ?? [
    {
      id: 'sess-1',
      program_id: 'prog-1',
      title: 'Day 1 Safety',
      session_date: '2026-10-01',
      start_time: '08:00',
      end_time: '12:00',
      status: 'completed',
    },
    {
      id: 'sess-2',
      program_id: 'prog-1',
      title: 'Day 2 Welding',
      session_date: '2026-10-02',
      start_time: '08:00',
      end_time: '12:00',
      status: 'completed',
    },
    {
      id: 'sess-holiday',
      program_id: 'prog-1',
      title: 'Holiday Session',
      session_date: '2026-10-03',
      start_time: '08:00',
      end_time: '12:00',
      status: 'scheduled',
    },
  ];
  const programs = options?.programs ?? [{ id: 'prog-1', name: 'SMAW NC II' }];
  const exceptions = options?.exceptions ?? [
    { exception_date: '2026-10-03', program_id: null },
  ];
  const attendance = options?.attendance ?? [
    { session_id: 'sess-1', trainee_id: 'tr-1', status: 'present' },
    { session_id: 'sess-1', trainee_id: 'tr-2', status: 'late' },
    { session_id: 'sess-2', trainee_id: 'tr-1', status: 'excused' },
    // tr-2 has no record on sess-2 -> unrecorded = 1
  ];
  const enrollments = options?.enrollments ?? [
    { trainee_id: 'tr-1', program_id: 'prog-1' },
    { trainee_id: 'tr-2', program_id: 'prog-1' },
  ];
  const trainees = options?.trainees ?? [
    { id: 'tr-1', first_name: 'Alice', last_name: 'Santos', email: 'alice@example.com' },
    { id: 'tr-2', first_name: 'Ben', last_name: 'Cruz', email: 'ben@example.com' },
  ];

  (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
    if (table === 'program_sessions') {
      return createChainableQuery({ data: sessions, error: null }, { eq: options?.sessionEqSpy });
    }
    if (table === 'programs') {
      return createChainableQuery({ data: programs, error: null });
    }
    if (table === 'attendance_exceptions') {
      return createChainableQuery({ data: exceptions, error: null });
    }
    if (table === 'attendance') {
      return createChainableQuery({ data: attendance, error: null });
    }
    if (table === 'enrollments') {
      return createChainableQuery({ data: enrollments, error: null });
    }
    if (table === 'trainees') {
      return createChainableQuery({ data: trainees, error: null });
    }
    throw new Error(`Unexpected table: ${table}`);
  });
}

describe('buildAttendanceReport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('computes summary, byProgram, bySession, byTrainee, unrecorded, and excludes holiday dates', async () => {
    const sessionEqSpy = jest.fn();
    mockStandardAttendanceTables({ sessionEqSpy });

    const report = await buildAttendanceReport(
      { tenantId: 'tenant-1', role: 'local_admin', isSuperAdmin: false },
      { startDate: '2026-10-01', endDate: '2026-10-31', programId: 'prog-1' }
    );

    expect(sessionEqSpy).toHaveBeenCalledWith('tenant_id', 'tenant-1');
    expect(sessionEqSpy).toHaveBeenCalledWith('program_id', 'prog-1');

    // 3 sessions total, 1 holiday excluded -> 2 active sessions x 2 trainees = 4 expected
    // 3 recorded (1 present, 1 late, 1 excused, 0 absent) -> 1 unrecorded, attended = 3 -> 75%
    expect(report.summary).toEqual({
      totalSessions: 3,
      excludedSessions: 1,
      activeSessions: 2,
      totalExpectedRecords: 4,
      totalRecordedRecords: 3,
      present: 1,
      absent: 0,
      late: 1,
      excused: 1,
      unrecorded: 1,
      attendanceRate: 75,
      recordCoverageRate: 75,
    });

    expect(report.byProgram).toHaveLength(1);
    expect(report.byProgram[0].programName).toBe('SMAW NC II');
    expect(report.byProgram[0].attendanceRate).toBe(75);

    expect(report.bySession).toHaveLength(2);
    expect(report.byTrainee).toEqual([
      {
        traineeId: 'tr-1',
        traineeName: 'Alice Santos',
        email: 'alice@example.com',
        programId: 'prog-1',
        programName: 'SMAW NC II',
        expected: 2,
        recorded: 2,
        present: 1,
        late: 0,
        absent: 0,
        excused: 1,
        unrecorded: 0,
        attendanceRate: 100,
      },
      {
        traineeId: 'tr-2',
        traineeName: 'Ben Cruz',
        email: 'ben@example.com',
        programId: 'prog-1',
        programName: 'SMAW NC II',
        expected: 2,
        recorded: 1,
        present: 0,
        late: 1,
        absent: 0,
        excused: 0,
        unrecorded: 1,
        attendanceRate: 50,
      },
    ]);

    expect(report.trend).toHaveLength(2);
    expect(report.trend[0].date).toBe('2026-10-01');
    expect(report.trend[1].date).toBe('2026-10-02');
  });

  it('returns empty collections and zero metrics when there are no sessions', async () => {
    mockStandardAttendanceTables({ sessions: [] });

    const report = await buildAttendanceReport(
      { tenantId: 'tenant-1', role: 'staff_training_coordinator', isSuperAdmin: false },
      {}
    );

    expect(report.summary.totalSessions).toBe(0);
    expect(report.summary.unrecorded).toBe(0);
    expect(report.byProgram).toEqual([]);
    expect(report.bySession).toEqual([]);
    expect(report.byTrainee).toEqual([]);
    expect(report.trend).toEqual([]);
  });

  it('excludes future sessions (> today PHT) from active sessions, expected records, and attendance rate', async () => {
    mockStandardAttendanceTables({
      sessions: [
        {
          id: 'sess-past-1',
          program_id: 'prog-1',
          title: 'Day 1',
          session_date: '2026-10-01',
          start_time: '08:00',
          end_time: '12:00',
          status: 'completed',
        },
        {
          id: 'sess-future-1',
          program_id: 'prog-1',
          title: 'Future Session',
          session_date: '2099-12-31',
          start_time: '08:00',
          end_time: '12:00',
          status: 'scheduled',
        },
      ],
      exceptions: [],
      attendance: [
        { session_id: 'sess-past-1', trainee_id: 'tr-1', status: 'present' },
        { session_id: 'sess-past-1', trainee_id: 'tr-2', status: 'late' },
      ],
    });

    const report = await buildAttendanceReport(
      { tenantId: 'tenant-1', role: 'local_admin', isSuperAdmin: false },
      { startDate: '2026-10-01', endDate: '2099-12-31', programId: 'prog-1' }
    );

    expect(report.summary.totalSessions).toBe(1);
    expect(report.summary.activeSessions).toBe(1);
    expect(report.summary.totalExpectedRecords).toBe(2);
    expect(report.summary.unrecorded).toBe(0);
    expect(report.summary.attendanceRate).toBe(100);
    expect(report.byTrainee.every((t) => t.expected === 1 && t.attendanceRate === 100)).toBe(true);
  });
});

describe('buildSimplePdf pagination', () => {
  it('paginates >44 lines across multiple valid PDF 1.4 pages without clipping', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `Record line ${i + 1}`);
    const pdfBytes = buildSimplePdf('LARGE REPORT', lines);
    const pdfText = Buffer.from(pdfBytes).toString('latin1');

    expect(pdfText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfText).toContain('/Type /Pages /Count 3');
    expect(pdfText).toContain('(LARGE REPORT) Tj');
    expect(pdfText).toContain('(LARGE REPORT \\(continued\\)) Tj');
    expect(pdfText).toContain('(Record line 1) Tj');
    expect(pdfText).toContain('(Record line 100) Tj');
    expect(pdfText).toContain('(Page 1 of 3) Tj');
    expect(pdfText).toContain('(Page 3 of 3) Tj');
    expect(pdfText).toContain('%%EOF');
  });

  it('produces a valid single-page PDF when lines are empty', () => {
    const pdfBytes = buildSimplePdf('EMPTY REPORT', []);
    const pdfText = Buffer.from(pdfBytes).toString('latin1');

    expect(pdfText).toContain('/Type /Pages /Count 1');
    expect(pdfText).toContain('(EMPTY REPORT) Tj');
    expect(pdfText).toContain('(Page 1 of 1) Tj');
  });
});

describe('GET /api/reports/attendance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks staff_inventory_manager with 403 via requireRoleAsync', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      error: new Response(JSON.stringify({ success: false, error: 'Insufficient permissions' }), {
        status: 403,
      }),
    });

    const req = { url: 'http://localhost:3003/api/reports/attendance' } as NextRequest;
    const response = await getAttendanceReport(req);

    expect(requireRoleAsync).toHaveBeenCalledWith(req, [
      'super_admin',
      'local_admin',
      'staff_training_coordinator',
    ]);
    expect(response.status).toBe(403);
  });

  it('returns JSON attendance report including byTrainee and summary.unrecorded for local_admin', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'u-1', tenantId: 'tenant-1', role: 'local_admin' },
    });
    mockStandardAttendanceTables();

    const req = {
      url: 'http://localhost:3003/api/reports/attendance?startDate=2026-10-01&endDate=2026-10-31&program_id=prog-1',
    } as NextRequest;
    const response = await getAttendanceReport(req);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.summary.unrecorded).toBe(1);
    expect(body.data.byTrainee).toHaveLength(2);
  });
});

describe('GET /api/reports/[type]/csv and /pdf', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 403 for staff_inventory_manager requesting attendance CSV or PDF', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'inv-1', tenantId: 'tenant-1', role: 'staff_inventory_manager' },
    });

    const req = { url: 'http://localhost:3003/api/reports/attendance/csv' } as NextRequest;
    const csvRes = await getReportCsv(req, { params: Promise.resolve({ type: 'attendance' }) });
    const pdfRes = await getReportPdf(req, { params: Promise.resolve({ type: 'attendance' }) });

    expect(csvRes.status).toBe(403);
    expect(pdfRes.status).toBe(403);
  });

  it('exports attendance CSV and PDF for staff_training_coordinator', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'coord-1', tenantId: 'tenant-1', role: 'staff_training_coordinator' },
    });
    mockStandardAttendanceTables();

    const req = {
      url: 'http://localhost:3003/api/reports/attendance/csv?startDate=2026-10-01&endDate=2026-10-31&program_id=prog-1',
    } as NextRequest;

    const csvRes = await getReportCsv(req, { params: Promise.resolve({ type: 'attendance' }) });
    const csvText = await csvRes.text();
    expect(csvRes.status).toBe(200);
    expect(csvText).toContain(
      'trainee_name,email,program,expected_sessions,present,late,absent,excused,unrecorded,attendance_rate'
    );
    expect(csvText).toContain('Alice Santos,alice@example.com,SMAW NC II,2,1,0,0,1,0,100');
    expect(csvText).toContain('Ben Cruz,ben@example.com,SMAW NC II,2,0,1,0,0,1,50');

    const pdfRes = await getReportPdf(req, { params: Promise.resolve({ type: 'attendance' }) });
    const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString('latin1');
    expect(pdfRes.status).toBe(200);
    expect(pdfText).toContain('ATTENDANCE REPORT');
    expect(pdfText).toContain('Attendance rate: 75%');
    expect(pdfText).toContain('Alice Santos | SMAW NC II');
  });

  it('includes returned_lendings and attendance metrics in dashboard CSV/PDF for local_admin, but omits attendance for staff_inventory_manager', async () => {
    (itemService.getAllItems as jest.Mock).mockResolvedValue([
      { id: 'i-1', name: 'Hammer', category: 'Tools', status: 'available', quantity: 5, available_quantity: 4 },
    ]);
    (lendingService.getAllLendings as jest.Mock).mockResolvedValue([
      { id: 'l-1', status: 'active', quantity: 1, lent_date: '2026-10-01', expected_return_date: '2026-10-05' },
      { id: 'l-2', status: 'returned', quantity: 1, lent_date: '2026-10-01', expected_return_date: '2026-10-05', actual_return_date: '2026-10-04' },
    ]);
    (traineeService.getAllTrainees as jest.Mock).mockResolvedValue([{ id: 'tr-1' }]);
    (programService.getAllPrograms as jest.Mock).mockResolvedValue([{ id: 'prog-1', name: 'SMAW NC II' }]);
    mockStandardAttendanceTables();

    // local_admin -> includes attendance & returned_lendings
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'admin-1', tenantId: 'tenant-1', role: 'local_admin' },
    });
    const req = { url: 'http://localhost:3003/api/reports/dashboard/csv' } as NextRequest;

    const adminCsv = await (await getReportCsv(req, { params: Promise.resolve({ type: 'dashboard' }) })).text();
    expect(programService.getAllPrograms).toHaveBeenCalledWith({ tenantId: 'tenant-1' });
    expect(adminCsv).toContain('lendings,returned_lendings,1');
    expect(adminCsv).toContain('attendance,active_sessions,2');
    expect(adminCsv).toContain('attendance,attendance_rate,75');

    const adminPdfBuf = await (await getReportPdf(req, { params: Promise.resolve({ type: 'dashboard' }) })).arrayBuffer();
    const adminPdfText = Buffer.from(adminPdfBuf).toString('latin1');
    expect(adminPdfText).toContain('Lendings returned: 1');
    expect(adminPdfText).toContain('Attendance active sessions: 2');
    expect(adminPdfText).toContain('Attendance rate: 75%');

    // staff_inventory_manager -> includes returned_lendings, omits attendance
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'inv-1', tenantId: 'tenant-1', role: 'staff_inventory_manager' },
    });
    const invCsv = await (await getReportCsv(req, { params: Promise.resolve({ type: 'dashboard' }) })).text();
    expect(invCsv).toContain('lendings,returned_lendings,1');
    expect(invCsv).not.toContain('attendance,');

    const invPdfBuf = await (await getReportPdf(req, { params: Promise.resolve({ type: 'dashboard' }) })).arrayBuffer();
    const invPdfText = Buffer.from(invPdfBuf).toString('latin1');
    expect(invPdfText).toContain('Lendings returned: 1');
    expect(invPdfText).not.toContain('Attendance rate:');
  });

  it('emits one row per actual enrollment in trainees CSV and PDF, preserving multi-program enrollments and tenant scoping', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'admin-1', tenantId: 'tenant-1', role: 'local_admin' },
    });
    (programService.getAllPrograms as jest.Mock).mockResolvedValue([
      { id: 'prog-1', name: 'SMAW NC II', status: 'active' },
      { id: 'prog-2', name: 'Driving NC II', status: 'active' },
    ]);
    (traineeService.getAllTrainees as jest.Mock).mockResolvedValue([
      { id: 'tr-1', first_name: 'Alice', last_name: 'Santos', email: 'alice@example.com', status: 'active' },
    ]);

    const enrollmentEqSpy = jest.fn();
    const enrollmentGteSpy = jest.fn();
    const enrollmentLtSpy = jest.fn();

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'enrollments') {
        return createChainableQuery(
          {
            data: [
              { trainee_id: 'tr-1', program_id: 'prog-1', enrollment_date: '2026-10-05', status: 'enrolled' },
              { trainee_id: 'tr-1', program_id: 'prog-2', enrollment_date: '2026-10-10', status: 'completed' },
              // Soft-deleted trainee not present in traineeService.getAllTrainees -> must be excluded
              { trainee_id: 'tr-deleted', program_id: 'prog-1', enrollment_date: '2026-10-12', status: 'enrolled' },
            ],
            error: null,
          },
          { eq: enrollmentEqSpy, gte: enrollmentGteSpy, lt: enrollmentLtSpy }
        );
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const req = {
      url: 'http://localhost:3003/api/reports/trainees/csv?startDate=2026-10-01&endDate=2026-10-31',
    } as NextRequest;

    const csvText = await (await getReportCsv(req, { params: Promise.resolve({ type: 'trainees' }) })).text();
    expect(programService.getAllPrograms).toHaveBeenCalledWith({ tenantId: 'tenant-1' });
    expect(enrollmentEqSpy).toHaveBeenCalledWith('tenant_id', 'tenant-1');
    expect(enrollmentGteSpy).not.toHaveBeenCalled();
    expect(enrollmentLtSpy).not.toHaveBeenCalled();

    const csvLines = csvText.trim().split('\n');
    expect(csvLines[0]).toBe('full_name,email,program,enrollment_status,trainee_status,enrollment_date');
    expect(csvLines).toHaveLength(3); // header + 2 enrollments for Alice (deleted trainee excluded)
    expect(csvText).toContain('Alice Santos,alice@example.com,SMAW NC II,enrolled,active,2026-10-05');
    expect(csvText).toContain('Alice Santos,alice@example.com,Driving NC II,completed,active,2026-10-10');

    const pdfBuf = await (await getReportPdf(req, { params: Promise.resolve({ type: 'trainees' }) })).arrayBuffer();
    const pdfText = Buffer.from(pdfBuf).toString('latin1');
    expect(pdfText).toContain('Total enrollments: 2');
    expect(pdfText).toContain('Unique trainees: 1');
    expect(pdfText).toContain('Alice Santos | alice@example.com | SMAW NC II | enrolled | active | 2026-10-05');
    expect(pdfText).toContain('Alice Santos | alice@example.com | Driving NC II | completed | active | 2026-10-10');
  });

  it('includes borrower_name, Returned count, lent_date, expected_return_date, and actual_return_date in lendings CSV/PDF', async () => {
    (requireRoleAsync as jest.Mock).mockResolvedValue({
      user: { userId: 'inv-1', tenantId: 'tenant-1', role: 'staff_inventory_manager' },
    });
    (lendingService.getAllLendings as jest.Mock).mockResolvedValue([
      {
        id: 'l-1',
        item: { name: 'Welding Mask' },
        borrower_name: 'Carlos Reyes',
        status: 'returned',
        quantity: 2,
        lent_date: '2026-10-01',
        expected_return_date: '2026-10-05',
        actual_return_date: '2026-10-04',
      },
      {
        id: 'l-2',
        item: { name: 'Safety Gloves' },
        trainee: { first_name: 'Dana', last_name: 'Lim' },
        status: 'active',
        quantity: 1,
        lent_date: '2026-10-06',
        expected_return_date: '2026-10-10',
      },
      {
        id: 'l-3',
        item: { name: 'Wrench' },
        status: 'overdue',
        quantity: 1,
        lent_date: '2026-09-20',
        expected_return_date: '2026-09-25',
      },
    ]);

    const req = { url: 'http://localhost:3003/api/reports/lendings/csv' } as NextRequest;

    const csvText = await (await getReportCsv(req, { params: Promise.resolve({ type: 'lendings' }) })).text();
    expect(csvText).toContain(
      'id,item_name,borrower_name,status,quantity,lent_date,expected_return_date,actual_return_date'
    );
    expect(csvText).toContain('l-1,Welding Mask,Carlos Reyes,returned,2,2026-10-01,2026-10-05,2026-10-04');
    expect(csvText).toContain('l-2,Safety Gloves,Dana Lim,active,1,2026-10-06,2026-10-10,');
    expect(csvText).toContain('l-3,Wrench,Unknown Borrower,overdue,1,2026-09-20,2026-09-25,');

    const pdfBuf = await (await getReportPdf(req, { params: Promise.resolve({ type: 'lendings' }) })).arrayBuffer();
    const pdfText = Buffer.from(pdfBuf).toString('latin1');
    expect(pdfText).toContain('Returned: 1');
    expect(pdfText).toContain(
      'Welding Mask | Carlos Reyes | qty 2 | returned | lent 2026-10-01 | due 2026-10-05 | returned 2026-10-04'
    );
    expect(pdfText).toContain('Safety Gloves | Dana Lim | qty 1 | active | lent 2026-10-06 | due 2026-10-10');
    expect(pdfText).toContain('Wrench | Unknown Borrower | qty 1 | overdue');
  });
});

describe('GET /api/reports/trainees', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('defaults status filter, preserves active enrollments across date ranges, and matches multi-program enrollments', async () => {
    (requireTenantContext as jest.Mock).mockReturnValue({
      context: {
        tenantId: 'tenant-1',
        userId: 'admin-1',
        role: 'local_admin',
        isSuperAdmin: false,
      },
    });

    const enrollmentInSpy = jest.fn();
    const enrollmentGteSpy = jest.fn();
    const enrollmentLtSpy = jest.fn();

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'enrollments') {
        return createChainableQuery(
          {
            data: [
              { id: 'e-1', trainee_id: 'tr-1', program_id: 'prog-1', status: 'enrolled', enrollment_date: '2026-10-05' },
              { id: 'e-2', trainee_id: 'tr-1', program_id: 'prog-2', status: 'completed', enrollment_date: '2026-10-12' },
            ],
            error: null,
          },
          { in: enrollmentInSpy, gte: enrollmentGteSpy, lt: enrollmentLtSpy }
        );
      }
      if (table === 'programs') {
        return createChainableQuery({
          data: [
            { id: 'prog-1', name: 'SMAW NC II' },
            { id: 'prog-2', name: 'Driving NC II' },
          ],
          error: null,
        });
      }
      if (table === 'trainees') {
        return createChainableQuery({
          data: [
            {
              id: 'tr-1',
              first_name: 'Alice',
              last_name: 'Santos',
              employment_status: 'Unemployed',
              status: 'active',
            },
          ],
          error: null,
        });
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const req = {
      url: 'http://localhost:3003/api/reports/trainees?program_id=prog-2&startDate=2026-10-01&endDate=2026-10-31',
    } as NextRequest;
    const response = await getTraineesReport(req);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(enrollmentInSpy).toHaveBeenCalledWith('status', ['enrolled', 'active', 'completed']);
    expect(enrollmentGteSpy).not.toHaveBeenCalled();
    expect(enrollmentLtSpy).not.toHaveBeenCalled();
    expect(body.data.employmentStatusRecords).toEqual([
      {
        id: 'tr-1',
        name: 'Alice Santos',
        employmentStatus: 'Unemployed',
        traineeStatus: 'active',
        programId: 'prog-2',
        program: 'Driving NC II',
      },
    ]);
  });
});
