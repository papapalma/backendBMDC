/**
 * GET /api/items/:id/units — list individual physical units (001, 002, ...) for an item
 */
import { NextRequest, NextResponse } from 'next/server';
import { itemService } from '@/services/itemService';
import { requireTenantContext } from '@/middleware/tenantContext';
import { successResponse, notFoundResponse, forbiddenResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const GET = withErrorHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const ctxResult = requireTenantContext(request);
    if (ctxResult.error) return ctxResult.error as NextResponse;

    const { tenantId, role, isSuperAdmin } = ctxResult.context;
    const allowedRoles = ['super_admin', 'local_admin', 'staff_inventory_manager', 'staff_training_coordinator'];
    if (!allowedRoles.includes(role)) {
      return forbiddenResponse('Insufficient permissions');
    }

    const { id } = await params;
    const context = isSuperAdmin ? null : { tenantId, isSuperAdmin, userId: '', role };
    const units = await itemService.getItemUnits(context, id);

    if (units === null) {
      return notFoundResponse('Item not found');
    }

    return successResponse(units);
  }
);
