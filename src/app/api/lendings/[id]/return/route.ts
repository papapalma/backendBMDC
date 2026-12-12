import { NextRequest, NextResponse } from 'next/server';
import { lendingService } from '@/services/lendingService';
import { requireRoleAsync } from '@/middleware/auth';
import { returnLendingSchema } from '@/utils/validators';
import { successResponse, notFoundResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { activityLogService } from '@/services/activityLogService';

import { handleOptionsRequest } from '@/middleware/cors';

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// POST /api/lendings/:id/return - Return items from lending

export const POST = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => { const { id } = await params;
    const authResult = await requireRoleAsync(request, ['super_admin', 'local_admin', 'staff_inventory_manager']);
    if ('error' in authResult) return authResult.error as NextResponse;

    let body: Record<string, unknown> = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const validatedData = returnLendingSchema.parse(body);
    
    const tenantContext = {
      tenantId: authResult.user.tenantId,
      isSuperAdmin: authResult.user.role === 'super_admin',
      userId: authResult.user.userId,
      role: authResult.user.role,
    };

    const lending = await lendingService.returnLending(id, validatedData, authResult.user.userId, tenantContext);

    await activityLogService.logAction(
      authResult.user.userId,
      'return',
      'lending',
      id,
      validatedData,
      request,
      (lending as any).tenant_id || (authResult.user.role !== 'super_admin' ? authResult.user.tenantId : undefined)
    );
    
    return successResponse(lending, 'Items returned successfully'); }
);
