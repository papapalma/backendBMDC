/**
 * PUT    /api/attendance/locations/[id] — update an attendance location
 * DELETE /api/attendance/locations/[id] — deactivate an attendance location
 *
 * Enforces minimum 10m radius and blocks removing the last default location of a schedule.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireTenantContext } from '@/middleware/tenantContext';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { activityLogService } from '@/services/activityLogService';
import { MIN_LOCATION_RADIUS_M } from '@/lib/security';
import {
  successResponse,
  errorResponse,
  forbiddenResponse,
  notFoundResponse,
} from '@/utils/responses';

const updateLocationSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  radius_meters: z
    .number()
    .min(MIN_LOCATION_RADIUS_M, `Radius must be at least ${MIN_LOCATION_RADIUS_M} meters`)
    .max(50000, 'Radius cannot exceed 50,000 meters')
    .optional(),
  specific_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)')
    .nullable()
    .optional(),
}).strip();

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const PUT = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => {
  const { id } = await context.params;
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId, role, isSuperAdmin } = ctxResult.context;
  if (role !== 'local_admin') {
    return forbiddenResponse('Only local_admin can update attendance locations');
  }

  let fetchQuery = supabaseAdmin
    .from('program_geofences')
    .select('*')
    .eq('id', id)
    .eq('is_active', true);
  if (!isSuperAdmin) fetchQuery = fetchQuery.eq('tenant_id', tenantId);

  const { data: existing } = await fetchQuery.maybeSingle();
  if (!existing) return notFoundResponse('Attendance location not found');

  const body = await request.json();
  const validated = updateLocationSchema.parse(body);
  if (Object.keys(validated).length === 0) {
    return errorResponse('No valid fields to update');
  }

  const updatePayload = {
    ...validated,
    ...(validated.radius_meters !== undefined
      ? { radius_meters: Math.round(validated.radius_meters) }
      : {}),
  };

  const { data, error } = await supabaseAdmin
    .from('program_geofences')
    .update(updatePayload)
    .eq('id', id)
    .select('id, program_id, schedule_id, specific_date, name, latitude, longitude, radius_meters, is_active')
    .single();

  if (error) throw error;

  await activityLogService.logAction(userId, 'update', 'attendance_location', id, updatePayload);

  return successResponse(
    {
      ...data,
      latitude: Number(data.latitude),
      longitude: Number(data.longitude),
      radius_meters: Number(data.radius_meters),
    },
    'Attendance location updated'
  );
});

export const DELETE = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => {
  const { id } = await context.params;
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId, role, isSuperAdmin } = ctxResult.context;
  if (role !== 'local_admin') {
    return forbiddenResponse('Only local_admin can remove attendance locations');
  }

  let fetchQuery = supabaseAdmin
    .from('program_geofences')
    .select('id, tenant_id, program_id, schedule_id, specific_date, name')
    .eq('id', id)
    .eq('is_active', true);
  if (!isSuperAdmin) fetchQuery = fetchQuery.eq('tenant_id', tenantId);

  const { data: existing } = await fetchQuery.maybeSingle();
  if (!existing) return notFoundResponse('Attendance location not found');

  // Protect minimum-1-location rule on schedule default locations
  if (existing.schedule_id && !existing.specific_date) {
    const { count } = await supabaseAdmin
      .from('program_geofences')
      .select('id', { count: 'exact', head: true })
      .eq('schedule_id', existing.schedule_id)
      .is('specific_date', null)
      .eq('is_active', true);

    if ((count ?? 0) <= 1) {
      return errorResponse(
        'Cannot remove the last allowed location on an attendance schedule. At least one location is required.',
        400
      );
    }
  }

  // Soft-deactivate to preserve attendance.geofence_id audit FK
  const { error } = await supabaseAdmin
    .from('program_geofences')
    .update({ is_active: false })
    .eq('id', id);

  if (error) throw error;

  await activityLogService.logAction(userId, 'delete', 'attendance_location', id, {
    name: existing.name,
    specific_date: existing.specific_date,
  });

  return successResponse({ id }, 'Attendance location removed');
});
