/**
 * GET / POST /api/notifications/attendance-reminders
 *
 * Dispatches Web Push attendance reminders to enrolled trainees who have NOT yet
 * checked in for today's scheduled session.
 *
 * Dual authorization:
 *   1. Cron / external scheduler (GET or POST): `Authorization: Bearer <CRON_SECRET>` or `x-cron-secret`
 *      Automatically filters to currently-open morning/afternoon windows and deduplicates once per slot.
 *   2. Staff / Admin manual trigger (POST): JWT (`local_admin`, `staff_training_coordinator`, `super_admin`)
 *      with required `program_id` (scoped strictly to caller's tenant unless super_admin).
 */

import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantContext } from '@/middleware/tenantContext';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import {
  successResponse,
  forbiddenResponse,
  unauthorizedResponse,
  errorResponse,
  notFoundResponse,
} from '@/utils/responses';
import { dispatchAttendanceReminders } from '@/services/attendanceReminderService';

const reminderBodySchema = z.object({
  program_id: z.string().uuid('Invalid program ID').optional(),
  tenant_id: z.string().uuid('Invalid tenant ID').optional(),
  session_label: z.enum(['morning', 'afternoon']).optional(),
});

function hasValidCronSecret(request: NextRequest): boolean {
  const configured = process.env.CRON_SECRET;
  if (!configured || configured.length < 12) return false;

  const authHeader = request.headers.get('authorization');
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const headerSecret = request.headers.get('x-cron-secret')?.trim() || bearer;
  if (!headerSecret) return false;

  const expectedBuf = Buffer.from(configured, 'utf8');
  const providedBuf = Buffer.from(headerSecret, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  if (!hasValidCronSecret(request)) {
    return unauthorizedResponse('Valid CRON_SECRET required');
  }

  const { searchParams } = new URL(request.url);
  const rawParams = {
    program_id: searchParams.get('program_id') || undefined,
    tenant_id: searchParams.get('tenant_id') || undefined,
    session_label: searchParams.get('session_label') || undefined,
  };

  let validated: z.infer<typeof reminderBodySchema>;
  try {
    validated = reminderBodySchema.parse(rawParams);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const issues = err.issues || (err as any).errors || [];
      return errorResponse(`Validation failed: ${issues[0]?.message || 'Invalid query'}`, 400);
    }
    return errorResponse('Validation failed', 400);
  }

  const summary = await dispatchAttendanceReminders({
    programId: validated.program_id,
    tenantId: validated.tenant_id,
    sessionLabel: validated.session_label,
    onlyOpenWindows: !validated.session_label,
    dedupeAuto: true,
  });

  return successResponse(
    {
      date: summary.date,
      programsChecked: summary.programsChecked,
      skippedClosedWindows: summary.skippedClosedWindows,
      skippedAlreadySent: summary.skippedAlreadySent,
      pendingTrainees: summary.pendingTrainees,
      pushSent: summary.pushSent,
      pushFailed: summary.pushFailed,
      pushRemoved: summary.pushRemoved,
      programs: summary.programs,
    },
    summary.foundSessions === 0
      ? 'No sessions scheduled for today'
      : `Automatic attendance reminders checked (${summary.pushSent} push delivered)`
  );
});

export const POST = withErrorHandler(async (request: NextRequest) => {
  const isCron = hasValidCronSecret(request);

  let callerTenantId: string | undefined;
  let callerUserId: string | undefined;
  let isSuperAdmin = false;

  if (!isCron) {
    const ctxResult = requireTenantContext(request);
    if (ctxResult.error) return ctxResult.error as NextResponse;

    const { tenantId, userId, role, isSuperAdmin: superAdmin } = ctxResult.context;
    const allowedRoles = ['local_admin', 'staff_training_coordinator', 'super_admin'];
    if (!allowedRoles.includes(role)) {
      return forbiddenResponse('Insufficient permissions to send attendance reminders');
    }

    callerTenantId = superAdmin ? undefined : tenantId;
    callerUserId = userId;
    isSuperAdmin = superAdmin;
  }

  let rawBody: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text.trim()) rawBody = JSON.parse(text);
  } catch {
    return errorResponse('Invalid JSON in request body', 400);
  }

  let validated: z.infer<typeof reminderBodySchema>;
  try {
    validated = reminderBodySchema.parse(rawBody);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const issues = err.issues || (err as any).errors || [];
      return errorResponse(`Validation failed: ${issues[0]?.message || 'Invalid request'}`, 400);
    }
    return errorResponse('Validation failed', 400);
  }

  // Manual staff triggers must specify a program_id to prevent accidental tenant-wide blasts
  if (!isCron && !validated.program_id) {
    return errorResponse('program_id is required when triggering attendance reminders manually', 400);
  }

  const effectiveTenantFilter =
    callerTenantId || (isCron || isSuperAdmin ? validated.tenant_id : undefined);

  const summary = await dispatchAttendanceReminders({
    programId: validated.program_id,
    tenantId: effectiveTenantFilter,
    sessionLabel: validated.session_label,
    callerUserId,
    onlyOpenWindows: isCron && !validated.session_label,
    dedupeAuto: isCron,
  });

  if (summary.foundSessions === 0) {
    if (!isCron && validated.program_id) {
      return notFoundResponse('No session is scheduled for this program today');
    }
    return successResponse(
      {
        date: summary.date,
        programsChecked: 0,
        pendingTrainees: 0,
        pushSent: 0,
        pushFailed: 0,
        pushRemoved: 0,
      },
      'No sessions scheduled for today'
    );
  }

  return successResponse(
    {
      date: summary.date,
      programsChecked: summary.programsChecked,
      pendingTrainees: summary.pendingTrainees,
      pushSent: summary.pushSent,
      pushFailed: summary.pushFailed,
      pushRemoved: summary.pushRemoved,
      programs: summary.programs,
    },
    summary.pendingTrainees === 0
      ? 'All enrolled trainees have already recorded attendance for this session'
      : `Attendance reminders processed for ${summary.pendingTrainees} pending trainee(s) (${summary.pushSent} push delivered)`
  );
});
