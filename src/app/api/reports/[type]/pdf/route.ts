import { NextRequest, NextResponse } from 'next/server';
import { requireRoleAsync } from '@/middleware/auth';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { forbiddenResponse } from '@/utils/responses';
import { buildSimplePdf, createPdfDownloadResponse } from '@/utils/export';
import { itemService } from '@/services/itemService';
import { lendingService } from '@/services/lendingService';
import { traineeService } from '@/services/traineeService';
import { programService } from '@/services/programService';
import { buildAttendanceReport } from '@/services/attendanceReportService';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { fetchAllRows } from '@/lib/supabasePagination';

// OPTIONS /api/reports/:type/pdf - Handle CORS preflight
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

// GET /api/reports/:type/pdf - Export report to PDF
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

    let lines: string[] = [];
    let title = `${type.toUpperCase()} REPORT`;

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

      title = 'ATTENDANCE REPORT';
      lines = [
        ...(startDate || endDate ? [`Period: ${startDate || 'Start'} to ${endDate || 'Present'}`] : []),
        `Active sessions: ${report.summary.activeSessions} (Excluded: ${report.summary.excludedSessions})`,
        `Attendance rate: ${report.summary.attendanceRate}%`,
        `Record coverage: ${report.summary.recordCoverageRate}%`,
        `Present: ${report.summary.present} | Late: ${report.summary.late} | Absent: ${report.summary.absent} | Excused: ${report.summary.excused} | Unrecorded: ${report.summary.unrecorded}`,
      ];

      if (report.byProgram.length > 0) {
        lines.push('BY PROGRAM');
        for (const program of report.byProgram) {
          lines.push(
            `${program.programName} | sessions ${program.sessions} | rate ${program.attendanceRate}% | P:${program.present} L:${program.late} A:${program.absent} E:${program.excused}`
          );
        }
      }

      if (report.byTrainee.length > 0) {
        lines.push('BY TRAINEE');
        for (const trainee of report.byTrainee) {
          lines.push(
            `${trainee.traineeName} | ${trainee.programName} | rate ${trainee.attendanceRate}% | P:${trainee.present} L:${trainee.late} A:${trainee.absent} E:${trainee.excused} U:${trainee.unrecorded}`
          );
        }
      } else if (report.bySession.length > 0) {
        lines.push('BY SESSION');
        for (const session of report.bySession) {
          lines.push(
            `${session.sessionDate} | ${session.title} | ${session.programName} | rate ${session.attendanceRate}% | P:${session.present} L:${session.late} A:${session.absent} E:${session.excused}`
          );
        }
      }
    } else if (type === 'inventory') {
      const items = await itemService.getAllItems(context, {});
      lines = [
        `Total items: ${items.length}`,
        `Low stock: ${items.filter((item) => item.status === 'low_stock' || item.status === 'out_of_stock').length}`,
        ...items.map(
          (item) =>
            `${item.name} | ${item.category} | qty ${item.quantity} | available ${item.available_quantity} | ${item.status}`
        ),
      ];
    } else if (type === 'lendings') {
      const lendings = await lendingService.getAllLendings(context, {
        start_date: startDate,
        end_date: endDate,
      });
      lines = [
        `Total lendings: ${lendings.length}`,
        `Active: ${lendings.filter((lending) => lending.status === 'active').length}`,
        `Returned: ${lendings.filter((lending) => lending.status === 'returned').length}`,
        `Overdue: ${lendings.filter((lending) => lending.status === 'overdue').length}`,
        ...lendings.map(
          (lending) =>
            `${lending.item?.name || 'Unknown item'} | ${resolveBorrowerName(lending)} | qty ${lending.quantity} | ${lending.status} | lent ${lending.lent_date} | due ${lending.expected_return_date}${lending.actual_return_date ? ` | returned ${lending.actual_return_date}` : ''}`
        ),
      ];
    } else if (type === 'trainees') {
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

      const validEnrollments = enrollments.filter(
        (enrollment) =>
          traineeById.has(enrollment.trainee_id) && programNameById.has(enrollment.program_id)
      );
      const uniqueTraineeIds = new Set(validEnrollments.map((enrollment) => enrollment.trainee_id));

      lines = [
        ...(startDate || endDate ? [`Period: ${startDate || 'Start'} to ${endDate || 'Present'}`] : []),
        `Total enrollments: ${validEnrollments.length}`,
        `Unique trainees: ${uniqueTraineeIds.size}`,
        ...validEnrollments.map((enrollment) => {
          const trainee = traineeById.get(enrollment.trainee_id)!;
          const fullName = `${trainee.first_name || ''} ${trainee.last_name || ''}`.trim();
          const programName = programNameById.get(enrollment.program_id) || '';
          return `${fullName} | ${trainee.email || ''} | ${programName} | ${enrollment.status} | ${trainee.status} | ${enrollment.enrollment_date || ''}`;
        }),
      ];
    } else if (type === 'programs') {
      const allPrograms = await programService.getAllPrograms({ tenantId: context.tenantId });
      const programs = programId
        ? allPrograms.filter((program) => program.id === programId)
        : allPrograms;
      lines = [
        `Total programs: ${programs.length}`,
        `Active: ${programs.filter((program) => program.status === 'active').length}`,
        ...programs.map(
          (program) => `${program.name} | ${program.status} | ${program.start_date} to ${program.end_date}`
        ),
      ];
    } else if (type === 'dashboard') {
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
      title = 'DASHBOARD SUMMARY REPORT';
      lines = [
        `Inventory total items: ${items.length}`,
        `Inventory low stock items: ${items.filter((item) => item.status === 'low_stock' || item.status === 'out_of_stock').length}`,
        `Lendings total: ${lendings.length}`,
        `Lendings active: ${lendings.filter((lending) => lending.status === 'active').length}`,
        `Lendings returned: ${lendings.filter((lending) => lending.status === 'returned').length}`,
        `Lendings overdue: ${lendings.filter((lending) => lending.status === 'overdue').length}`,
        `Trainees total: ${trainees.length}`,
        `Programs total: ${programs.length}`,
      ];
      if (attendanceReport) {
        lines.push(
          `Attendance active sessions: ${attendanceReport.summary.activeSessions}`,
          `Attendance rate: ${attendanceReport.summary.attendanceRate}%`,
          `Attendance breakdown: Present ${attendanceReport.summary.present}, Late ${attendanceReport.summary.late}, Absent ${attendanceReport.summary.absent}, Excused ${attendanceReport.summary.excused}`
        );
      }
    } else {
      lines = [`Unsupported report type: ${rawType}`];
    }

    const pdfBytes = buildSimplePdf(title, lines);
    return createPdfDownloadResponse(pdfBytes, `${type}-report.pdf`);
  }
);
