/**
 * GET  /api/attendance/locations?program_id=UUID[&schedule_id=UUID][&date=YYYY-MM-DD]
 * POST /api/attendance/locations — create a schedule default or date-specific location
 *
 * Roles:
 *   GET  — local_admin, staff_training_coordinator
 *   POST — local_admin only
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireTenantContext } from '@/middleware/tenantContext';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { activityLogService } from '@/services/activityLogService';
import { MIN_LOCATION_RADIUS_M, DEFAULT_LOCATION_RADIUS_M } from '@/lib/security';
import {
  successResponse,
  createdResponse,
  errorResponse,
  forbiddenResponse,
} from '@/utils/responses';

const createLocationSchema = z.object({
  program_id: z.string().uuid('Invalid program_id'),
  schedule_id: z.string().uuid('Invalid schedule_id').nullable().optional(),
  specific_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)')
    .nullable()
    .optional(),
  name: z.string().trim().min(1, 'Location name is required').max(255),
  latitude: z.number().min(-90, 'Latitude must be between -90 and 90').max(90),
  longitude: z.number().min(-180, 'Longitude must be between -180 and 180').max(180),
  radius_meters: z
    .number()
    .min(MIN_LOCATION_RADIUS_M, `Radius must be at least ${MIN_LOCATION_RADIUS_M} meters`)
    .max(50000, 'Radius cannot exceed 50,000 meters')
    .default(DEFAULT_LOCATION_RADIUS_M),
});

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, role, isSuperAdmin } = ctxResult.context;
  if (!['local_admin', 'staff_training_coordinator'].includes(role)) {
    return forbiddenResponse('Insufficient permissions to view attendance locations');
  }

  const { searchParams } = new URL(request.url);
  const programId = searchParams.get('program_id');
  const scheduleId = searchParams.get('schedule_id');
  const date = searchParams.get('date');

  if (!programId) {
    return errorResponse('program_id query parameter is required');
  }

  let query = supabaseAdmin
    .from('program_geofences')
    .select('id, program_id, schedule_id, specific_date, name, latitude, longitude, radius_meters, is_active, created_at')
    .eq('program_id', programId)
    .eq('is_active', true)
    .order('created_at', { ascending: true });

  if (!isSuperAdmin) {
    query = query.eq('tenant_id', tenantId);
  }
  if (scheduleId) {
    query = query.eq('schedule_id', scheduleId);
  }
  if (date) {
    query = query.eq('specific_date', date);
  }

  const { data, error } = await query;
  if (error) throw error;

  const normalized = (data ?? []).map((r: any) => ({
    ...r,
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
    radius_meters: Number(r.radius_meters),
  }));

  return successResponse(normalized);
});

export const POST = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId, role } = ctxResult.context;
  if (role !== 'local_admin') {
    return forbiddenResponse('Only local_admin can create attendance locations');
  }

  const body = await request.json();
  const validated = createLocationSchema.parse(body);

  const { data, error } = await supabaseAdmin
    .from('program_geofences')
    .insert({
      tenant_id: tenantId,
      program_id: validated.program_id,
      schedule_id: validated.schedule_id ?? null,
      specific_date: validated.specific_date ?? null,
      name: validated.name,
      latitude: validated.latitude,
      longitude: validated.longitude,
      radius_meters: Math.round(validated.radius_meters),
      is_active: true,
    })
    .select('id, program_id, schedule_id, specific_date, name, latitude, longitude, radius_meters, is_active, created_at')
    .single();

  if (error) throw error;

  await activityLogService.logAction(userId, 'create', 'attendance_location', data.id, {
    program_id: validated.program_id,
    schedule_id: validated.schedule_id ?? null,
    specific_date: validated.specific_date ?? null,
    name: validated.name,
    radius_meters: Math.round(validated.radius_meters),
  });

  return createdResponse(
    {
      ...data,
      latitude: Number(data.latitude),
      longitude: Number(data.longitude),
      radius_meters: Number(data.radius_meters),
    },
    'Attendance location added'
  );
});
