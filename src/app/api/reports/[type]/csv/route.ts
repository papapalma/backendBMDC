import { NextRequest, NextResponse } from 'next/server';
import { requireRoleAsync } from '@/middleware/auth';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { forbiddenResponse } from '@/utils/responses';
import { createCsvDownloadResponse, objectsToCsv } from '@/utils/export';
import { itemService } from '@/services/itemService';
import { lendingService } from '@/services/lendingService';
import { traineeService } from '@/services/traineeService';
import { programService } from '@/services/programService';
import { buildAttendanceReport } from '@/services/attendanceReportService';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { fetchAllRows } from '@/lib/supabasePagination';

// OPTIONS /api/reports/:type/csv - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

const normalizeType = (rawType: string): string => {
  const type = rawType.toLowerCase();
  if (type === 'items') return 'inventory';
  if (type === 'lending') return 'lendings';
  if (type === 'all') return 'dashboard';
  return type;
};

const resolveBorrowerName = (lending: {
  borrower_name?: string | null;
  trainee?: { first_name?: string | null; last_name?: string | null } | null;
}): string =>
  lending.borrower_name?.trim() ||
  [lending.trainee?.first_name, lending.trainee?.last_name].filter(Boolean).join(' ').trim() ||
  'Unknown Borrower';

// GET /api/reports/:type/csv - Export report to CSV
export const GET = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ type: string }> }) => {
    const authResult = await requireRoleAsync(request, [
      'super_admin',
      'local_admin',
      'staff_inventory_manager',
      'staff_training_coordinator',
    ]);
    if ('error' in authResult) return authResult.error as NextResponse;

    const user = authResult.user;
    const context = {
      userId: user.userId,
      tenantId: user.tenantId,
      role: user.role,
      isSuperAdmin: user.role === 'super_admin',
    };

    const { type: rawType } = await params;
    const type = normalizeType(rawType);
    const { searchParams } = new URL(request.url);

    const startDate = searchParams.get('startDate') || searchParams.get('start_date') || undefined;
    const endDate = searchParams.get('endDate') || searchParams.get('end_date') || undefined;
    const programId = searchParams.get('program_id') || searchParams.get('program') || undefined;
    const sessionId = searchParams.get('session_id') || searchParams.get('session') || undefined;

    if (type === 'attendance') {
      if (user.role === 'staff_inventory_manager') {
        return forbiddenResponse('Insufficient permissions to export attendance reports');
      }

      const report = await buildAttendanceReport(context, {
        startDate,
        endDate,
        programId,
        sessionId,
      });

      if (report.byTrainee.length > 0) {
        const columns = [
          'trainee_name',
          'email',
          'program',
          'expected_sessions',
          'present',
          'late',
          'absent',
          'excused',
          'unrecorded',
          'attendance_rate',
        ];
        const rows = report.byTrainee.map((row) => ({
          trainee_name: row.traineeName,
          email: row.email,
          program: row.programName,
          expected_sessions: row.expected,
          present: row.present,
          late: row.late,
          absent: row.absent,
          excused: row.excused,
          unrecorded: row.unrecorded,
          attendance_rate: row.attendanceRate,
        }));
        return createCsvDownloadResponse(objectsToCsv(rows, columns), 'attendance-report.csv');
      }

      if (report.bySession.length > 0) {
        const columns = [
          'session_title',
          'session_date',
          'program',
          'expected',
          'recorded',
          'present',
          'late',
          'absent',
          'excused',
          'attendance_rate',
        ];
        const rows = report.bySession.map((session) => ({
          session_title: session.title,
          session_date: session.sessionDate,
          program: session.programName,
          expected: session.expected,
          recorded: session.recorded,
          present: session.present,
          late: session.late,
          absent: session.absent,
          excused: session.excused,
          attendance_rate: session.attendanceRate,
        }));
        return createCsvDownloadResponse(objectsToCsv(rows, columns), 'attendance-report.csv');
      }

      return createCsvDownloadResponse(
        objectsToCsv([], [
          'trainee_name',
          'email',
          'program',
          'expected_sessions',
          'present',
          'late',
          'absent',
          'excused',
          'unrecorded',
          'attendance_rate',
        ]),
        'attendance-report.csv'
      );
    }

    if (type === 'inventory') {
      const rows = (await itemService.getAllItems(context, {})).map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        status: item.status,
        quantity: item.quantity,
        available_quantity: item.available_quantity,
      }));
      return createCsvDownloadResponse(
        objectsToCsv(rows, ['id', 'name', 'category', 'status', 'quantity', 'available_quantity']),
        'inventory-report.csv'
      );
    }

    if (type === 'lendings') {
      const rows = (
        await lendingService.getAllLendings(context, { start_date: startDate, end_date: endDate })
      ).map((lending) => ({
        id: lending.id,
        item_name: lending.item?.name || '',
        borrower_name: resolveBorrowerName(lending),
        status: lending.status,
        quantity: lending.quantity,
        lent_date: lending.lent_date,
        expected_return_date: lending.expected_return_date,
        actual_return_date: lending.actual_return_date || '',
      }));
      return createCsvDownloadResponse(
        objectsToCsv(rows, [
          'id',
          'item_name',
          'borrower_name',
          'status',
          'quantity',
          'lent_date',
          'expected_return_date',
          'actual_return_date',
        ]),
        'lendings-report.csv'
      );
    }

    if (type === 'trainees') {
      const [programs, trainees, enrollments] = await Promise.all([
        programService.getAllPrograms({ tenantId: context.tenantId }),
        traineeService.getAllTrainees(context, {}),
        fetchAllRows<{
          trainee_id: string;
          program_id: string;
          enrollment_date: string | null;
          status: string;
        }>(() => {
          let query = supabaseAdmin
            .from('enrollments')
            .select('trainee_id, program_id, enrollment_date, status')
            .eq('tenant_id', context.tenantId)
            .in('status', ['enrolled', 'active', 'completed']);
          if (programId) query = query.eq('program_id', programId);
          return query.order('enrollment_date', { ascending: true });
        }),
      ]);

      const programNameById = new Map(programs.map((program) => [program.id, program.name]));
      const traineeById = new Map(trainees.map((trainee) => [trainee.id, trainee]));

      const rows = enrollments
        .filter(
          (enrollment) =>
            traineeById.has(enrollment.trainee_id) && programNameById.has(enrollment.program_id)
        )
        .map((enrollment) => {
          const trainee = traineeById.get(enrollment.trainee_id)!;
          return {
            full_name: `${trainee.first_name || ''} ${trainee.last_name || ''}`.trim(),
            email: trainee.email || '',
            program: programNameById.get(enrollment.program_id) || '',
            enrollment_status: enrollment.status,
            trainee_status: trainee.status,
            enrollment_date: enrollment.enrollment_date || '',
          };
        });

      return createCsvDownloadResponse(
        objectsToCsv(rows, [
          'full_name',
          'email',
          'program',
          'enrollment_status',
          'trainee_status',
          'enrollment_date',
        ]),
        'trainees-report.csv'
      );
    }

    if (type === 'programs') {
      const allPrograms = await programService.getAllPrograms({ tenantId: context.tenantId });
      const filteredPrograms = programId
        ? allPrograms.filter((program) => program.id === programId)
        : allPrograms;

      const rows = filteredPrograms.map((program) => ({
        id: program.id,
        name: program.name,
        status: program.status,
        start_date: program.start_date,
        end_date: program.end_date,
        duration_weeks: program.duration_weeks,
      }));
      return createCsvDownloadResponse(
        objectsToCsv(rows, ['id', 'name', 'status', 'start_date', 'end_date', 'duration_weeks']),
        'programs-report.csv'
      );
    }

    if (type === 'dashboard') {
      const includeAttendance = user.role !== 'staff_inventory_manager';
      const [items, lendings, trainees, programs, attendanceReport] = await Promise.all([
        itemService.getAllItems(context, {}),
        lendingService.getAllLendings(context, { start_date: startDate, end_date: endDate }),
        traineeService.getAllTrainees(context, {}),
        programService.getAllPrograms({ tenantId: context.tenantId }),
        includeAttendance
          ? buildAttendanceReport(context, { startDate, endDate, programId })
          : Promise.resolve(null),
      ]);

      const rows: Array<{ module: string; metric: string; value: number }> = [
        { module: 'inventory', metric: 'total_items', value: items.length },
        {
          module: 'inventory',
          metric: 'low_stock_items',
          value: items.filter((item) => item.status === 'low_stock' || item.status === 'out_of_stock').length,
        },
        { module: 'lendings', metric: 'total_lendings', value: lendings.length },
        {
          module: 'lendings',
          metric: 'active_lendings',
          value: lendings.filter((lending) => lending.status === 'active').length,
        },
        {
          module: 'lendings',
          metric: 'returned_lendings',
          value: lendings.filter((lending) => lending.status === 'returned').length,
        },
        {
          module: 'lendings',
          metric: 'overdue_lendings',
          value: lendings.filter((lending) => lending.status === 'overdue').length,
        },
        { module: 'trainees', metric: 'total_trainees', value: trainees.length },
        { module: 'programs', metric: 'total_programs', value: programs.length },
      ];

      if (attendanceReport) {
        rows.push(
          { module: 'attendance', metric: 'active_sessions', value: attendanceReport.summary.activeSessions },
          { module: 'attendance', metric: 'attendance_rate', value: attendanceReport.summary.attendanceRate },
          { module: 'attendance', metric: 'present', value: attendanceReport.summary.present },
          { module: 'attendance', metric: 'late', value: attendanceReport.summary.late },
          { module: 'attendance', metric: 'absent', value: attendanceReport.summary.absent },
          { module: 'attendance', metric: 'excused', value: attendanceReport.summary.excused }
        );
      }

      return createCsvDownloadResponse(
        objectsToCsv(rows, ['module', 'metric', 'value']),
        'dashboard-report.csv'
      );
    }

    return createCsvDownloadResponse(
      objectsToCsv([{ error: `Unsupported report type: ${rawType}` }]),
      'unsupported-report.csv'
    );
  }
);
