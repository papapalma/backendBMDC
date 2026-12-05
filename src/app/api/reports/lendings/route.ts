import { NextRequest, NextResponse } from 'next/server';
import { lendingService } from '@/services/lendingService';
import { requireAuthAsync } from '@/middleware/auth';
import { successResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';

// OPTIONS /api/reports/lendings - Handle CORS preflight

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/reports/lendings - Get lendings report

export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireAuthAsync(request);
  if ('error' in authResult) return authResult.error as NextResponse;
  
  const user = authResult.user;
  const context = {
    userId: user.userId,
    tenantId: user.tenantId,
    role: user.role,
    isSuperAdmin: user.role === 'super_admin',
  };
  
  const { searchParams } = new URL(request.url);
  const start_date = searchParams.get('start_date') || searchParams.get('startDate') || undefined;
  const end_date = searchParams.get('end_date') || searchParams.get('endDate') || undefined;
  
  const lendings = await lendingService.getAllLendings(context, { start_date, end_date });
  const now = new Date();
  const isOverdue = (l: any) =>
    l.status === 'overdue' ||
    (l.status === 'active' && Boolean(l.expected_return_date) && new Date(l.expected_return_date) < now);

  const activeLendings = lendings.filter(l => l.status === 'active' || l.status === 'overdue').length;
  const overdueLendings = lendings.filter(isOverdue).length;
  const returnedLendings = lendings.filter(l => l.status === 'returned').length;
  const returnRate = lendings.length > 0
    ? Number(((returnedLendings / lendings.length) * 100).toFixed(2))
    : 0;

  const report = {
    totalLendings: lendings.length,
    totalTransactions: lendings.length,
    byStatus: lendings.reduce((acc, lending) => {
      acc[lending.status] = (acc[lending.status] || 0) + 1;
      return acc;
    }, {} as Record<string, number>),
    activeLendings,
    activeLoans: activeLendings,
    overdueLendings,
    overdueItems: overdueLendings,
    returnedLendings,
    returnRate,
    totalItemsBorrowed: lendings.reduce(
      (sum, lending) => sum + lending.quantity,
      0
    ),
  };
  
  return successResponse(report);
});
