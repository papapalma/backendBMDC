/** * GET  /api/attendance/schedules?program_id=UUID  — list schedules for a program * POST /api/attendance/schedules  — create a new schedule * * Roles: *  GET  — local_admin, staff_training_coordinator *  POST — local_admin only */import { NextRequest, NextResponse } from 'next/server';

import { z } from 'zod';

import { supabaseAdmin } from '@/lib/supabase-admin';

import { requireTenantContext } from '@/middleware/tenantContext';

import { withErrorHandler } from '@/middleware/errorHandler';

import { handleOptionsRequest } from '@/middleware/cors';

import { activityLogService } from '@/services/activityLogService';

import { successResponse,  errorResponse,  forbiddenResponse,  createdResponse,} from '@/utils/responses';

import { MIN_LOCATION_RADIUS_M, DEFAULT_LOCATION_RADIUS_M } from '@/lib/security';

const scheduleLocationInputSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, 'Location name is required').max(255),
  latitude: z.number().min(-90, 'Latitude must be between -90 and 90').max(90, 'Latitude must be between -90 and 90'),
  longitude: z.number().min(-180, 'Longitude must be between -180 and 180').max(180, 'Longitude must be between -180 and 180'),
  radius_meters: z
    .number()
    .min(MIN_LOCATION_RADIUS_M, `Radius must be at least ${MIN_LOCATION_RADIUS_M} meters`)
    .max(50000, 'Radius cannot exceed 50,000 meters')
    .default(DEFAULT_LOCATION_RADIUS_M),
});

// Validation schema
const scheduleSchema = z.object({
  program_id: z.string().uuid('Invalid program ID'),
  name: z.string().min(1, 'Name is required').max(255),
  effective_date_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)'),
  effective_date_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (YYYY-MM-DD)'),
  morning_open: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time (HH:MM)'),
  morning_close: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time (HH:MM)'),
  morning_late_threshold: z.number().int().min(1).default(15),
  afternoon_open: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time (HH:MM)'),
  afternoon_close: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time (HH:MM)'),
  afternoon_late_threshold: z.number().int().min(1).default(15),
  locations: z
    .array(scheduleLocationInputSchema)
    .min(1, 'At least one allowed attendance location is required'),
})
  .refine(d => d.effective_date_end >= d.effective_date_start, {
    message: 'effective_date_end must be on or after effective_date_start',
    path: ['effective_date_end'],
  })
  .refine(d => d.morning_close > d.morning_open, {
    message: 'morning_close must be after morning_open',
    path: ['morning_close'],
  })
  .refine(d => d.afternoon_close > d.afternoon_open, {
    message: 'afternoon_close must be after afternoon_open',
    path: ['afternoon_close'],
  });

// Handlers

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, role, isSuperAdmin } = ctxResult.context;

  const allowedRoles = ['local_admin', 'staff_training_coordinator'];
  if (!allowedRoles.includes(role)) {
    return forbiddenResponse('Insufficient permissions to view attendance schedules');
  }

const { searchParams } = new URL(request.url);
  const programId = searchParams.get('program_id');
  if (!programId) {
    return errorResponse('program_id query parameter is required');
  }

let query = supabaseAdmin
    .from('attendance_schedules')
    .select('*')
    .eq('program_id', programId)
    .neq('status', 'archived')
    .order('created_at', { ascending: false });

  if (!isSuperAdmin) {
    query = query.eq('tenant_id', tenantId);
  }

const { data, error } = await query;
  if (error) throw error;
  const schedules = data ?? [];

  // Attach default locations per schedule (graceful fallback if migration 022 isn't applied yet)
  if (schedules.length > 0) {
    let locQuery = supabaseAdmin
      .from('program_geofences')
      .select('id, program_id, schedule_id, specific_date, name, latitude, longitude, radius_meters, is_active')
      .eq('program_id', programId)
      .eq('is_active', true)
      .is('specific_date', null);

    if (!isSuperAdmin) {
      locQuery = locQuery.eq('tenant_id', tenantId);
    }

    const { data: locRows, error: locErr } = await locQuery;
    if (!locErr && locRows) {
      const normalized = locRows.map((r: any) => ({
        ...r,
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        radius_meters: Number(r.radius_meters),
      }));
      const enriched = schedules.map((s: any) => ({
        ...s,
        locations: normalized.filter((l: any) => l.schedule_id === s.id || l.schedule_id === null),
      }));
      return successResponse(enriched);
    }
  }

  return successResponse(schedules.map((s: any) => ({ ...s, locations: [] })));
});

export const POST = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId, role } = ctxResult.context;
  if (role !== 'local_admin') {
    return forbiddenResponse('Only local_admin can create attendance schedules');
  }

  const body = await request.json();
  const validated = scheduleSchema.parse(body);
  const { locations, ...scheduleFields } = validated;

  const { data, error } = await supabaseAdmin
    .from('attendance_schedules')
    .insert({
      ...scheduleFields,
      tenant_id: tenantId,
      created_by: userId,
      status: 'inactive',
    })
    .select()
    .single();

  if (error) throw error;

  const locationInserts = locations.map((loc) => ({
    tenant_id: tenantId,
    program_id: validated.program_id,
    schedule_id: data.id,
    specific_date: null,
    name: loc.name,
    latitude: loc.latitude,
    longitude: loc.longitude,
    radius_meters: Math.round(loc.radius_meters),
    is_active: true,
  }));

  const { data: insertedLocations, error: locInsertError } = await supabaseAdmin
    .from('program_geofences')
    .insert(locationInserts)
    .select('id, program_id, schedule_id, specific_date, name, latitude, longitude, radius_meters, is_active');

  if (locInsertError) {
    // Roll back orphan schedule if location creation fails
    await supabaseAdmin.from('attendance_schedules').delete().eq('id', data.id);
    throw locInsertError;
  }

  await activityLogService.logAction(
    userId,
    'create',
    'attendance_schedule',
    data.id,
    { name: validated.name, program_id: validated.program_id, location_count: locations.length }
  );

  return createdResponse(
    {
      ...data,
      locations: (insertedLocations ?? []).map((r: any) => ({
        ...r,
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        radius_meters: Number(r.radius_meters),
      })),
    },
    'Attendance schedule created'
  );
});
