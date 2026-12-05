import { NextRequest, NextResponse } from 'next/server';
import { requireRoleAsync } from '@/middleware/auth';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { successResponse } from '@/utils/responses';
import { buildAttendanceReport } from '@/services/attendanceReportService';

// OPTIONS /api/reports/attendance - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/reports/attendance - Get attendance analytics report
export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireRoleAsync(request, [
    'super_admin',
    'local_admin',
    'staff_training_coordinator',
  ]);
  if ('error' in authResult) return authResult.error as NextResponse;

  const user = authResult.user;
  const { searchParams } = new URL(request.url);
  const startDate = searchParams.get('startDate') || searchParams.get('start_date') || undefined;
  const endDate = searchParams.get('endDate') || searchParams.get('end_date') || undefined;
  const programId = searchParams.get('program') || searchParams.get('program_id') || undefined;
  const sessionId = searchParams.get('session') || searchParams.get('session_id') || undefined;

  const report = await buildAttendanceReport(
    {
      tenantId: user.tenantId,
      role: user.role,
      isSuperAdmin: user.role === 'super_admin',
    },
    { startDate, endDate, programId, sessionId }
  );

  return successResponse(report);
});
