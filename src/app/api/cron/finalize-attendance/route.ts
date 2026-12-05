import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { handleOptionsRequest } from '@/middleware/cors';
import { withErrorHandler } from '@/middleware/errorHandler';
import { errorResponse, successResponse, unauthorizedResponse } from '@/utils/responses';
import { finalizePastAttendance } from '@/services/attendanceFinalizationService';

function isValidCronSecret(request: NextRequest, expected: string): boolean {
  const authHeader = request.headers.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = (request.headers.get('x-cron-secret') || '').trim();
  const provided = bearerToken || headerToken;

  if (!provided) return false;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

// OPTIONS /api/cron/finalize-attendance - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// POST /api/cron/finalize-attendance - Scheduled post-midnight attendance finalization
export const POST = withErrorHandler(async (request: NextRequest) => {
  const expectedSecret = process.env.CRON_SECRET?.trim();
  if (!expectedSecret) {
    return errorResponse('CRON_SECRET is not configured on the server', 503);
  }

  if (!isValidCronSecret(request, expectedSecret)) {
    return unauthorizedResponse('Invalid or missing cron secret');
  }

  const { searchParams } = new URL(request.url);
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text.trim()) {
      body = JSON.parse(text) as Record<string, unknown>;
    }
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const tenantId =
    (typeof body.tenantId === 'string' && body.tenantId) ||
    searchParams.get('tenant_id') ||
    undefined;
  const programId =
    (typeof body.programId === 'string' && body.programId) ||
    searchParams.get('program_id') ||
    undefined;
  const startDate =
    (typeof body.startDate === 'string' && body.startDate) ||
    searchParams.get('startDate') ||
    searchParams.get('start_date') ||
    undefined;
  const endDate =
    (typeof body.endDate === 'string' && body.endDate) ||
    searchParams.get('endDate') ||
    searchParams.get('end_date') ||
    undefined;

  const result = await finalizePastAttendance({
    tenantId,
    programId,
    startDate,
    endDate,
  });

  return successResponse(result, 'Past attendance finalized successfully');
});
