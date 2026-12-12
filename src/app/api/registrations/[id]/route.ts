import { NextRequest, NextResponse } from 'next/server';
import { registrationService, ConflictError } from '@/services/registrationService';
import { requireRoleAsync } from '@/middleware/auth';
import { requireTenantContext } from '@/middleware/tenantContext';
import { reviewRegistrationSchema } from '@/utils/validators';
import { successResponse, errorResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { activityLogService } from '@/services/activityLogService';
import { resolveTraineeOcrAlerts } from '@/services/reviewAlertService';
import { handleOptionsRequest } from '@/middleware/cors';
import { logger } from '@/utils/logger';
import { sendPushNotificationToTargets } from '@/services/pushService';

// OPTIONS /api/registrations/[id]

export async function OPTIONS(request: NextRequest) { return handleOptionsRequest(request); }

// GET /api/registrations/[id] - Get a single registration

export const GET = withErrorHandler(async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const authResult = await requireRoleAsync(request, ['local_admin', 'staff_training_coordinator', 'staff_inventory_manager']);
  if ('error' in authResult) return authResult.error as NextResponse;

  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const context = ctxResult.context;

  const resolvedParams = await params;
  const registration = await registrationService.getRegistrationById(context, resolvedParams.id);
  if (!registration) return errorResponse('Registration not found', 404);

  return successResponse(registration); });

// PATCH /api/registrations/[id] - Approve or reject a registration

export const PATCH = withErrorHandler(async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const authResult = await requireRoleAsync(request, ['local_admin', 'staff_training_coordinator']);
  if ('error' in authResult) return authResult.error as NextResponse;

  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const context = ctxResult.context;

  const body = await request.json();
  const { action, rejection_reason } = reviewRegistrationSchema.parse(body);
  // Ensure registration exists and belongs to the tenant (or super admin)

const resolvedParams = await params;
  const existing = await registrationService.getRegistrationById(context, resolvedParams.id);
  if (!existing) return errorResponse('Registration not found', 404);

  if (action === 'approve') {
    let result;
    try {
      result = await registrationService.approveRegistration(resolvedParams.id, authResult.user.userId);
    } catch (err) {
      if (err instanceof ConflictError) {
        return errorResponse(err.message, 409);
      }
      throw err;
    }

    await resolveTraineeOcrAlerts({
      tenantId: context.tenantId,
      traineeId: result.trainee.id,
      reviewerId: authResult.user.userId,
      action: 'registration_reviewed',
    });

    await activityLogService.logAction(
      authResult.user.userId,
      'approve_registration',
      'trainee',
      result.trainee.id,
      { registration_id: resolvedParams.id }
    );

    const approvedUserId =
      (result as any).user?.id ||
      (result.trainee as any)?.user_id ||
      (existing as any).user_id;
    void sendPushNotificationToTargets(
      context.tenantId,
      {
        userIds: approvedUserId ? [approvedUserId] : [],
        traineeIds: result.trainee?.id ? [result.trainee.id] : [],
      },
      {
        title: 'Registration Approved',
        body: 'Your training registration has been approved. Open BMDC to view your schedule.',
        tag: `registration-decision-${resolvedParams.id}`,
        url: '/trainee/applications',
        data: {
          type: 'registration_approved',
          registrationId: resolvedParams.id,
        },
      }
    ).catch((pushErr) => {
      logger.warn('[Registration] Background approval push failed', {
        registrationId: resolvedParams.id,
        error: String(pushErr),
      });
    });

    const message = 'Registration approved. Trainee account processed successfully.';

    return successResponse(result, message); } else { await registrationService.rejectRegistration(resolvedParams.id, authResult.user.userId, rejection_reason);

    const rejectedTraineeId =
      (existing as any).trainee_id || (existing as any).trainee?.id || resolvedParams.id;
    const rejectedUserId =
      (existing as any).user_id || (existing as any).trainee?.user_id;
    await resolveTraineeOcrAlerts({
      tenantId: context.tenantId,
      traineeId: rejectedTraineeId,
      reviewerId: authResult.user.userId,
      action: 'registration_reviewed',
    });

    await activityLogService.logAction(
      authResult.user.userId,
      'reject_registration',
      'trainee',
      resolvedParams.id,
      { rejection_reason }
    );

    void sendPushNotificationToTargets(
      context.tenantId,
      {
        userIds: rejectedUserId ? [rejectedUserId] : [],
        traineeIds: rejectedTraineeId ? [rejectedTraineeId] : [],
      },
      {
        title: 'Registration Update',
        body: rejection_reason
          ? `Your registration was not approved: ${rejection_reason}`
          : 'Your registration status has been updated. Tap to view details.',
        tag: `registration-decision-${resolvedParams.id}`,
        url: '/trainee/applications',
        data: {
          type: 'registration_rejected',
          registrationId: resolvedParams.id,
        },
      }
    ).catch((pushErr) => {
      logger.warn('[Registration] Background rejection push failed', {
        registrationId: resolvedParams.id,
        error: String(pushErr),
      });
    });

    return successResponse(null, 'Registration rejected.'); } });
