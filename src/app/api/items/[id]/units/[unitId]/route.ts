/**
 * PATCH /api/items/:id/units/:unitId — update a unit's status (Available / Repair / Non-functional), condition, or notes
 */
import { NextRequest, NextResponse } from 'next/server';
import { itemService } from '@/services/itemService';
import { requireTenantContext } from '@/middleware/tenantContext';
import { updateItemUnitSchema } from '@/utils/validators';
import { successResponse, forbiddenResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { activityLogService } from '@/services/activityLogService';
import { handleOptionsRequest } from '@/middleware/cors';

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const PATCH = withErrorHandler(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ id: string; unitId: string }> }
  ) => {
    const ctxResult = requireTenantContext(request);
    if (ctxResult.error) return ctxResult.error as NextResponse;

    const { tenantId, userId, role, isSuperAdmin } = ctxResult.context;
    const allowedRoles = ['super_admin', 'local_admin', 'staff_inventory_manager'];
    if (!allowedRoles.includes(role)) {
      return forbiddenResponse('Insufficient permissions to update item units');
    }

    const { id, unitId } = await params;
    const body = await request.json();
    const validated = updateItemUnitSchema.parse(body);

    const context = isSuperAdmin ? null : { tenantId, isSuperAdmin, userId, role };
    const result = await itemService.updateItemUnit(context, id, unitId, validated, userId);

    await activityLogService.logAction(
      userId,
      'update',
      'item_unit',
      unitId,
      { itemId: id, ...validated },
      undefined,
      tenantId
    );

    return successResponse(result, 'Item unit updated successfully');
  }
);
