/**
 * GET /api/trainee-status/enrollment/:enrollmentId — get post-graduation status record for an enrollment
 *
 * Tenant-scoped. Trainees may only view status records for their own enrollments (IDOR guard).
 * Returns 200 { success: true, data: null } when the enrollment exists and is authorized
 * but no post-graduation status record has been created yet.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireTenantContext } from '@/middleware/tenantContext';
import { traineeStatusService } from '@/services/traineeStatusService';
import { successResponse, notFoundResponse, forbiddenResponse, errorResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { logger } from '@/utils/logger';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_READ_ROLES = ['local_admin', 'staff_training_coordinator', 'super_admin'];

// OPTIONS /api/trainee-status/enrollment/:enrollmentId - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/trainee-status/enrollment/:enrollmentId
export const GET = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ enrollmentId: string }> }) => {
    const ctxResult = requireTenantContext(request);
    if (ctxResult.error) return ctxResult.error as NextResponse;

    const { tenantId, userId, role, isSuperAdmin } = ctxResult.context;
    const { enrollmentId } = await params;

    if (!enrollmentId || !UUID_REGEX.test(enrollmentId)) {
      return errorResponse('Invalid enrollment ID format', 400);
    }

    let enrollmentQuery = supabaseAdmin
      .from('enrollments')
      .select('id, trainee_id, tenant_id')
      .eq('id', enrollmentId);

    if (!isSuperAdmin) {
      enrollmentQuery = enrollmentQuery.eq('tenant_id', tenantId);
    }

    const { data: enrollment, error: enrollmentError } = await enrollmentQuery.maybeSingle();

    if (enrollmentError) {
      logger.error('Failed to verify enrollment for trainee status lookup', {
        enrollmentId,
        tenantId,
        error: enrollmentError,
      });
      throw enrollmentError;
    }

    if (!enrollment) {
      return notFoundResponse('Enrollment not found');
    }

    if (role === 'trainee') {
      // Resolve trainee ID via trainee_accounts first, falling back to trainees.user_id (matches /api/trainees/me)
      let resolvedTraineeId: string | null = null;

      const { data: traineeAccount } = await supabaseAdmin
        .from('trainee_accounts')
        .select('trainee_id')
        .eq('user_id', userId)
        .maybeSingle();

      if (traineeAccount?.trainee_id) {
        resolvedTraineeId = traineeAccount.trainee_id;
      } else {
        const { data: traineeByUser } = await supabaseAdmin
          .from('trainees')
          .select('id')
          .eq('tenant_id', tenantId)
          .eq('user_id', userId)
          .maybeSingle();

        resolvedTraineeId = traineeByUser?.id ?? null;
      }

      if (!resolvedTraineeId || enrollment.trainee_id !== resolvedTraineeId) {
        return forbiddenResponse('You do not have permission to view this trainee status');
      }
    } else if (!ADMIN_READ_ROLES.includes(role)) {
      return forbiddenResponse('Insufficient permissions to view trainee status records');
    }

    const record = await traineeStatusService.getTraineeStatusByEnrollment(
      enrollmentId,
      enrollment.tenant_id || tenantId
    );

    return successResponse(record ?? null);
  }
);
