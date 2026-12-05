/**
 * Trainee self-service attendance submission route.
 *
 * GET  /api/attendance/submit?window=true  — current window status
 * GET  /api/attendance/submit?month=YYYY-MM  — monthly calendar data
 * POST /api/attendance/submit (multipart/form-data) — submit attendance + selfie
 *
 * Role: trainee only
 *
 * POST fields:
 *   selfie  (File, required)   — JPEG/PNG selfie image
 *   session_label   (string, required) — "morning" | "afternoon"
 *   gps_lat  (string, optional) — decimal latitude
 *   gps_lng  (string, optional) — decimal longitude
 *   gps_accuracy  (string, optional) — accuracy in metres
 *   gps_address  (string, optional) — reverse-geocoded address
 *   device_info  (string, optional) — JSON-serialised DeviceInfo object
 *   idempotency_key (string, optional) — UUID for duplicate detection
 *
 * Selfie storage path:
 *   /uploads/{tenant_id}/images/attendance/{traineeId}_{sessionId}_{am|pm}_{unixTs}.jpg
 * 
 * Task 19: Duplicate Detection
 * - If idempotency_key matches recent submission (within 5s), returns 409 Conflict
 * - Otherwise, new submission is created normally
 */
import { NextRequest, NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import sharp from 'sharp';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireRoleAsync } from '@/middleware/auth';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { checkRateLimit } from '@/utils/rateLimit';
import { activityLogService } from '@/services/activityLogService';
import { logger } from '@/utils/logger';
import { attendanceService } from '@/services/attendanceService';
import {
  UPLOAD_BASE_DIR,
  validateTenantId,
  getImageDir,
  initTenantDirectories,
} from '@/lib/fileStorage';
import {
  successResponse,
  errorResponse,
  notFoundResponse,
  createdResponse,
} from '@/utils/responses';
import { detectCompressionBomb } from '@/lib/security/decompression-bomb';
import {
  validateGPS,
  validateDeviceInfo,
  validateJsonbSize,
  validateAgainstLocations,
  getEffectiveLocationsForDate,
} from '@/lib/security/index';
import { reverseGeocode } from '@/lib/reverseGeocode';
import { maybeEncrypt, isEncryptionEnabled } from '@/lib/fileEncryption';
import { checkDuplicateSubmission, recordSubmission } from '@/lib/duplicateSubmissionDetection';
import { getPHTDateComponents } from '@/lib/timezone';

// ---------------------------------------------------------------------------
// Validation schema for non-file fields
// ---------------------------------------------------------------------------

const submitFieldsSchema = z.object({
  session_label: z.enum(['morning', 'afternoon']),
  gps_lat:  z.string().optional().nullable(),
  gps_lng:  z.string().optional().nullable(),
  gps_accuracy:  z.string().optional().nullable(),
  gps_address:   z.string().optional().nullable(),
  device_info:   z.string().optional().nullable(),  // JSON string
  attempt_number: z.string().optional().nullable(), // Client-side face verification attempt (1..5)
  idempotency_key: z.string().uuid().optional().nullable(),  // Task 19: idempotency key
});

const faceFailedBodySchema = z.object({
  session_label: z.enum(['morning', 'afternoon']),
  attempt_count: z.number().int().min(5).max(10).default(5),
});

// Allowed MIME types for selfie
const ALLOWED_SELFIE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

// Max selfie size: 10 MB (sharp will resize down anyway)
const MAX_SELFIE_BYTES = 10 * 1024 * 1024;

// Output dimensions for stored selfie
const SELFIE_MAX_DIM = 800;
const SELFIE_QUALITY = 85;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve trainee_id + program_id from the authenticated user_id */
async function resolveTrainee(userId: string) {
  // Try trainee_accounts first (normalized schema)
  let traineeId: string | null = null;
  let tenantId: string | null = null;

  const { data: account, error: accErr } = await supabaseAdmin
    .from('trainee_accounts')
    .select('trainee_id, tenant_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (account) {
    traineeId = account.trainee_id;
    tenantId = account.tenant_id;
  } else if (!accErr) {
    // trainee_accounts record doesn't exist, try direct trainee.user_id lookup
    const { data: traineeByUser, error: traineeUserErr } = await supabaseAdmin
      .from('trainees')
      .select('id, tenant_id')
      .eq('user_id', userId)
      .maybeSingle();

    if (traineeByUser) {
      traineeId = traineeByUser.id;
      tenantId = traineeByUser.tenant_id;
    }
  }

  if (!traineeId || !tenantId) return null;

  // Get trainee's current enrollment to find program_id (supports both 'enrolled' and 'active')
  const { data: enrollment, error: enrollErr } = await supabaseAdmin
    .from('enrollments')
    .select('program_id')
    .eq('trainee_id', traineeId)
    .in('status', ['enrolled', 'active'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (enrollErr) return null;

  // Get trainee profile for name fields and approved reference photo
  const { data: trainee, error: traineeErr } = await supabaseAdmin
    .from('trainees')
    .select('id, first_name, last_name, photo_path')
    .eq('id', traineeId)
    .single();

  if (traineeErr || !trainee) return null;

  return {
    id: trainee.id,
    tenant_id: tenantId,
    first_name: trainee.first_name,
    last_name: trainee.last_name,
    photo_path: trainee.photo_path ?? null,
    program_id: enrollment?.program_id || null,
  };
}

/** Return today's YYYY-MM-DD in Philippine Time (PHT, UTC+8) */
function todayInPHT(): string {
  const c = getPHTDateComponents(new Date());
  const month = String(c.month + 1).padStart(2, '0');
  const date = String(c.date).padStart(2, '0');
  return `${c.year}-${month}-${date}`;
}

/** Find today's program_session for the trainee's program */
async function findTodaySession(programId: string, tenantId: string) {
  const today = todayInPHT();

  const { data, error } = await supabaseAdmin
  .from('program_sessions')
  .select('id, session_date, start_time, end_time')
  .eq('program_id', programId)
  .eq('session_date', today)
  .eq('tenant_id', tenantId)
  .limit(1)
  .maybeSingle();

  if (error) throw error;
  return data;
}

/**
 * Store and process the selfie image.
 * Encrypts the image before storage if FILE_ENCRYPTION_ENABLED is true.
 * Returns the relative path stored in the database.
 */
async function storeSelfie(
  imageBuffer: Buffer,
  tenantId: string,
  traineeId: string,
  sessionId: string,
  sessionLabel: 'morning' | 'afternoon'
): Promise<string> {
  validateTenantId(tenantId);

  // Ensure the attendance image directory exists

  const dir = getImageDir(tenantId, 'attendance');
  await fs.mkdir(dir, { recursive: true });

  const labelSuffix = sessionLabel === 'morning' ? 'am' : 'pm';
  const timestamp   = Math.floor(Date.now() / 1000);
  const filename  = `${traineeId}_${sessionId}_${labelSuffix}_${timestamp}.jpg`;
  const absPath  = path.join(dir, filename);

  // Resize + convert to JPEG with sharp

  let processedBuffer = await sharp(imageBuffer)
    .rotate()  // auto-orient from EXIF
    .resize(SELFIE_MAX_DIM, SELFIE_MAX_DIM, {
      fit:  'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: SELFIE_QUALITY, mozjpeg: false })
    .toBuffer() as Buffer;

  // Task 10.3: Encrypt selfie before storage if encryption is enabled
  if (isEncryptionEnabled()) {
    processedBuffer = maybeEncrypt(processedBuffer);
  }

  await fs.writeFile(absPath, processedBuffer);

  return `/uploads/${tenantId}/images/attendance/${filename}`;
}

// ---------------------------------------------------------------------------
// OPTIONS
// ---------------------------------------------------------------------------

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// ---------------------------------------------------------------------------
// GET — window status or monthly calendar
// ---------------------------------------------------------------------------

export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireRoleAsync(request, ['trainee']);
  if ('error' in authResult) return authResult.error as NextResponse;

  const trainee = await resolveTrainee(authResult.user.userId);
  if (!trainee) return notFoundResponse('Trainee profile not found');

  const { searchParams } = new URL(request.url);

  // ?window=true — current window status, effective allowed locations, reference photo & lock state
  if (searchParams.get('window') === 'true') {
    const today = todayInPHT();

    if (!trainee.program_id) {
      return successResponse({
        isOpen: false,
        session_label: null,
        window_open: null,
        window_close: null,
        seconds_until_open: null,
        seconds_until_close: null,
        session_id: null,
        schedule_id: null,
        trainee_id: trainee.id,
        reference_photo_path: trainee.photo_path ?? null,
        allowed_locations: [],
        morning_status: null,
        afternoon_status: null,
        face_verification_locked: false,
      });
    }

    const [status, todaySession] = await Promise.all([
      attendanceService.getCurrentWindowStatus(trainee.program_id, trainee.tenant_id),
      findTodaySession(trainee.program_id, trainee.tenant_id),
    ]);

    const todayDow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const isTodayWeekend = todayDow === 0 || todayDow === 6;

    // Never report an open punch window if there is no scheduled session for today
    // (or if today is already marked as a holiday/non-attendance day)
    const effectiveStatus =
      !status.is_non_attendance_day && !todaySession
        ? {
            ...status,
            isOpen: false,
            session_label: null,
            seconds_until_open: null,
            seconds_until_close: null,
            is_non_attendance_day: true,
            non_attendance_type: (isTodayWeekend ? 'weekend' : 'no_session') as
              | 'weekend'
              | 'no_session',
            non_attendance_reason: isTodayWeekend ? 'Weekend' : 'No session scheduled',
          }
        : status;

    const allowedLocations = await getEffectiveLocationsForDate(
      trainee.program_id,
      trainee.tenant_id,
      effectiveStatus.schedule_id ?? null,
      today
    );

    let morningStatus: string | null = null;
    let afternoonStatus: string | null = null;
    if (todaySession) {
      const { data: todayAtt } = await supabaseAdmin
        .from('attendance')
        .select('morning_status, afternoon_status')
        .eq('session_id', todaySession.id)
        .eq('trainee_id', trainee.id)
        .maybeSingle();
      morningStatus = todayAtt?.morning_status ?? null;
      afternoonStatus = todayAtt?.afternoon_status ?? null;
    }

    const activeWindowStatus =
      effectiveStatus.session_label === 'morning'
        ? morningStatus
        : effectiveStatus.session_label === 'afternoon'
          ? afternoonStatus
          : null;

    return successResponse({
      ...effectiveStatus,
      session_id: todaySession?.id ?? null,
      schedule_id: effectiveStatus.schedule_id ?? null,
      trainee_id: trainee.id,
      reference_photo_path: trainee.photo_path ?? null,
      allowed_locations: allowedLocations,
      morning_status: morningStatus,
      afternoon_status: afternoonStatus,
      face_verification_locked: activeWindowStatus === 'absent',
    });
  }

  // ?month=YYYY-MM — monthly calendar
  const month = searchParams.get('month');
  if (month) {
    const match = month.match(/^(\d{4})-(\d{2})$/);
    if (!match) return errorResponse('Invalid month format. Use YYYY-MM');

    const year = parseInt(match[1], 10);
    const mon = parseInt(match[2], 10);

    const calendar = await attendanceService.getMonthlyCalendar(
      trainee.id,
      year,
      mon,
      trainee.tenant_id
    );
    return successResponse(calendar);
  }

  return errorResponse('Provide ?window=true or ?month=YYYY-MM');
});

// ---------------------------------------------------------------------------
// POST — submit attendance with selfie
// ---------------------------------------------------------------------------

export const POST = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireRoleAsync(request, ['trainee']);
  if ('error' in authResult) return authResult.error as NextResponse;

  // Resolve trainee to get tenantId and traineeId for rate limiting
  const trainee = await resolveTrainee(authResult.user.userId);
  if (!trainee) return notFoundResponse('Trainee profile not found');

  const { searchParams } = new URL(request.url);
  const action = searchParams.get('action');

  // ?action=face_failed — persist Absent immediately after 5 failed client-side face attempts
  if (action === 'face_failed') {
    const failRl = checkRateLimit(`face_failed:${trainee.tenant_id}:${trainee.id}`, {
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (failRl) return failRl;

    if (!trainee.program_id) {
      return errorResponse('You are not enrolled in any program', 400);
    }

    const rawBody = await request.json().catch(() => null);
    const parsedFail = faceFailedBodySchema.parse(rawBody ?? {});

    const session = await findTodaySession(trainee.program_id, trainee.tenant_id);
    if (!session) {
      return errorResponse('No session is scheduled for your program today', 400);
    }

    const absentRecord = await attendanceService.markFaceVerificationAbsent({
      trainee_id: trainee.id,
      session_id: session.id,
      session_label: parsedFail.session_label,
      tenant_id: trainee.tenant_id,
      attempt_number: parsedFail.attempt_count,
    });

    await activityLogService.logAction(
      authResult.user.userId,
      'face_verification_absent',
      'attendance',
      absentRecord.id,
      {
        trainee_id: trainee.id,
        session_id: session.id,
        session_label: parsedFail.session_label,
        attempt_count: parsedFail.attempt_count,
      }
    );

    return successResponse(
      absentRecord,
      'Marked absent after 5 failed face verification attempts'
    );
  }

  // Apply rate limiting
  const rlKey = `submit:${trainee.tenant_id}:${trainee.id}`;
  const rlResponse = checkRateLimit(rlKey, {
    limit: 5,
    windowMs: 60 * 60 * 1000, // 1 hour
  });
  if (rlResponse) return rlResponse; // 429 Too Many Requests

  // Parse multipart/form-data

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return errorResponse('Request must be multipart/form-data');
  }

  // Extract and validate non-file fields

  const rawFields = {
    session_label: formData.get('session_label'),
    gps_lat:  formData.get('gps_lat'),
    gps_lng:  formData.get('gps_lng'),
    gps_accuracy:  formData.get('gps_accuracy'),
    gps_address:   formData.get('gps_address'),
    device_info:   formData.get('device_info'),
    attempt_number: formData.get('attempt_number'),
    idempotency_key: formData.get('idempotency_key'),  // Task 19: idempotency key
  };

  const fields = submitFieldsSchema.parse(
  Object.fromEntries(
  Object.entries(rawFields).map(([k, v]) => [k, v ? String(v) : null])
  )
  );

  // Resolve tenant for later use
  const tenantId = trainee.tenant_id as string;

  // Find today's session early (needed for duplicate check and order validation)
  if (!trainee.program_id) {
    return errorResponse('You are not enrolled in any program', 400);
  }

  const session = await findTodaySession(trainee.program_id, tenantId);
  if (!session) {
    return errorResponse('No session is scheduled for your program today', 400);
  }

  // Task 19: Check for duplicate submission within 5-second window
  if (fields.idempotency_key) {
    const dupCheck = await checkDuplicateSubmission(
      fields.idempotency_key,
      trainee.id,
      session.id
    );
    
    if (dupCheck.isDuplicate) {
      await activityLogService.logAction(
        authResult.user.userId,
        'submit_duplicate',
        'attendance',
        dupCheck.cachedRecordId ?? 'unknown',
        {
          trainee_id: trainee.id,
          reason: dupCheck.reason,
          idempotency_key: fields.idempotency_key,
        }
      );
      return errorResponse(dupCheck.reason || 'Duplicate submission', 409);
    }
  }

  // Extract selfie file

const selfieFile = formData.get('selfie');
  if (!selfieFile || typeof selfieFile === 'string') {
  return errorResponse('selfie file is required');
  }

const file = selfieFile as File;

  if (!ALLOWED_SELFIE_TYPES.has(file.type)) {
  return errorResponse('Selfie must be a JPEG, PNG, or WebP image');
  }

const imageBuffer = Buffer.from(await file.arrayBuffer());
  if (imageBuffer.byteLength > MAX_SELFIE_BYTES) {
  return errorResponse('Selfie image is too large (max 10 MB)');
  }

  // ponytail: simple decompression bomb detection (upgrade: ClamAV for production)
  const bombCheck = await detectCompressionBomb(imageBuffer, file.type, file.name);
  if (bombCheck.isBomb) {
    return errorResponse(`File rejected: potential compression bomb (${bombCheck.reason})`, 400);
  }

  // Resolve trainee again for isolation check (already have trainee from above)
  // ponytail: simple boundary check (upgrade: move to RLS)
  // Trainee isolation verified via userId-based query in resolveTrainee() —
  // only trainees belonging to authenticated user can submit.
  if (!trainee.id) return errorResponse('Cannot submit for another trainee', 403);

  if (!trainee.program_id) {
  return errorResponse('You are not enrolled in any program', 400);
  }



  // Check active schedule window (PHT date)
  const today = todayInPHT();

  const schedule = await attendanceService.getActiveSchedule(
    trainee.program_id,
    today,
    tenantId
  );
  if (!schedule) {
    return errorResponse('No active attendance schedule found for today', 400);
  }

  // Check time window
  const windowStatus = await attendanceService.getCurrentWindowStatus(
    trainee.program_id,
    tenantId
  );
  if (!windowStatus.isOpen) {
    return errorResponse('Attendance window is currently closed', 400);
  }

  if (windowStatus.session_label !== fields.session_label) {
    return errorResponse(
      `The ${fields.session_label} window is not currently open. ` +
      `The active window is: ${windowStatus.session_label ?? 'none'}`,
      400
    );
  }

  // Morning and afternoon are independent half-day sessions:
  // trainees may check in during the afternoon window even if morning was missed.

  // Check non-attendance dates (holidays/exclusions — program-specific or global within tenant)
  if (trainee.program_id) {
    let exQuery = supabaseAdmin
      .from('attendance_exceptions')
      .select('id, exception_type')
      .eq('exception_date', today)
      .in('exception_type', ['no_attendance_day', 'holiday']);

    if (tenantId) exQuery = exQuery.eq('tenant_id', tenantId);
    if (typeof (exQuery as any).or === 'function') {
      exQuery = exQuery.or(`program_id.eq.${trainee.program_id},program_id.is.null`);
    } else {
      exQuery = exQuery.eq('program_id', trainee.program_id);
    }

    const { data: exceptions } = await exQuery;
    if (exceptions && exceptions.length > 0) {
      return errorResponse('Today is a non-attendance day', 400);
    }
  }

  // Parse and validate required GPS coordinates BEFORE storing selfie on disk
  const gpsLat  = fields.gps_lat  ? parseFloat(fields.gps_lat)  : undefined;
  const gpsLng  = fields.gps_lng  ? parseFloat(fields.gps_lng)  : undefined;
  const gpsAcc  = fields.gps_accuracy ? parseFloat(fields.gps_accuracy) : undefined;
  let gpsAddress = fields.gps_address?.trim() || undefined;

  if (gpsLat === undefined || gpsLng === undefined) {
    return errorResponse(
      'Location (GPS) is required to submit attendance. Please enable location access and try again.',
      400
    );
  }

  const gpsValidation = validateGPS(gpsLat, gpsLng, gpsAcc);
  if (!gpsValidation.valid) {
    return errorResponse(gpsValidation.reason || 'Invalid GPS data', 400);
  }

  // Require profile picture for client-side face verification reference
  if (!trainee.photo_path) {
    return errorResponse(
      'A profile picture is required before taking attendance. Please upload one on your profile page.',
      400
    );
  }

  // Validate multi-location geofence (schedule defaults + additive date-specific locations)
  let matchedGeofenceId: string | null = null;
  if (trainee.program_id) {
    const allowedLocations = await getEffectiveLocationsForDate(
      trainee.program_id,
      tenantId,
      schedule.schedule_id,
      today
    );

    const geoValidation = validateAgainstLocations(gpsLat, gpsLng, gpsAcc, allowedLocations);
    if (!geoValidation.valid) {
      await activityLogService.logAction(
        authResult.user.userId,
        'geofence_violation',
        'attendance',
        `violation_${session.id}`,
        {
          trainee_id: trainee.id,
          session_id: session.id,
          reason: geoValidation.reason,
          reason_code: geoValidation.reasonCode,
          gps_lat: gpsLat,
          gps_lng: gpsLng,
          gps_accuracy: gpsAcc,
        }
      );
      return NextResponse.json(
        {
          success: false,
          error: geoValidation.reason || 'Location outside authorized area',
          code: geoValidation.reasonCode.toUpperCase(),
          nearest_distance_m: geoValidation.nearestDistanceM,
          nearest_location_name: geoValidation.nearestLocation?.name ?? null,
        },
        { status: 403 }
      );
    }
    matchedGeofenceId = geoValidation.matchedLocation?.id ?? null;
  }

  // Best-effort reverse geocode when client did not supply an address (cached, 2.5s timeout, non-blocking)
  if (!gpsAddress) {
    gpsAddress = await reverseGeocode(gpsLat, gpsLng);
  }

  // Task 15.3: Validate gps_address JSONB size limit if provided
  // ponytail: one validation call, reuse existing validateJsonbSize
  if (gpsAddress !== undefined && gpsAddress !== null) {
    try {
      const gpsAddressObj = typeof gpsAddress === 'string' ? JSON.parse(gpsAddress) : gpsAddress;
      const gpsAddressCheck = validateJsonbSize('gps_address', gpsAddressObj);
      if (!gpsAddressCheck.valid) {
        return errorResponse(gpsAddressCheck.reason || 'gps_address exceeds size limit', 400);
      }
    } catch (err) {
      // If gps_address is not valid JSON, treat as plain string
      const gpsAddressCheck = validateJsonbSize('gps_address', gpsAddress);
      if (!gpsAddressCheck.valid) {
        return errorResponse(gpsAddressCheck.reason || 'gps_address exceeds size limit', 400);
      }
    }
  }

  // Ensure tenant directories exist (lazy init)

await initTenantDirectories(tenantId);

  // Store selfie and get relative path

const selfiePath = await storeSelfie(
  imageBuffer,
  tenantId,
  trainee.id,
  session.id,
  fields.session_label
  );

  // Extract IP from headers

const ip =
  request.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
  request.headers.get('x-real-ip') ??
  'unknown';

  // Parse and validate device_info JSON (Task 17.3: Apply validation on submission)
  // Task 17: Before processing, validate device_info with schema
  let deviceInfo: Record<string, unknown> = {};
  if (fields.device_info) {
    try {
      const parsed = JSON.parse(fields.device_info);
      const deviceValidation = validateDeviceInfo(parsed);
      if (!deviceValidation.valid) {
        return errorResponse(`Invalid device_info: ${deviceValidation.reason}`, 400);
      }
      deviceInfo = deviceValidation.data as Record<string, unknown>;
    } catch (err) {
      return errorResponse('device_info must be valid JSON', 400);
    }
  }
  deviceInfo.ip = ip;

  const parsedAttempt = fields.attempt_number ? parseInt(fields.attempt_number, 10) : 1;
  const attemptNumber = Number.isFinite(parsedAttempt) && parsedAttempt >= 1 && parsedAttempt <= 5
    ? parsedAttempt
    : 1;

  // Submit attendance
  const record = await attendanceService.submitTraineeAttendance({
    trainee_id:    trainee.id,
    session_id:    session.id,
    session_label: fields.session_label,
    selfie_path:   selfiePath,
    gps_lat:       gpsLat,
    gps_lng:       gpsLng,
    gps_accuracy:  gpsAcc,
    gps_address:   gpsAddress,
    geofence_id:   matchedGeofenceId,
    device_info:   deviceInfo,
    attempt_number: attemptNumber,
    tenant_id:     tenantId,
  });

  // Task 19: Record idempotency key for duplicate detection
  if (fields.idempotency_key) {
    await recordSubmission(
      fields.idempotency_key,
      trainee.id,
      session.id,
      record.id
    );
  }

  await activityLogService.logAction(
    authResult.user.userId,
    'submit_attendance',
    'attendance',
    record.id,
    {
      trainee_id:    trainee.id,
      session_id:    session.id,
      session_label: fields.session_label,
      status:        record.status,
      selfie_path:   selfiePath,
      geofence_id:   matchedGeofenceId,
      attempt_number: attemptNumber,
    }
  );

  // Task 11.1: Log GPS data submission as READ action (trainee submitting their own GPS)
  // ponytail: one line log entry per GPS read, existing logger
  if (gpsLat !== undefined && gpsLng !== undefined) {
    await activityLogService.logAction(
      authResult.user.userId,
      'access_gps_data',
      'attendance',
      record.id,
      {
        trainee_id: trainee.id,
        action_type: 'gps_submission',
        gps_accuracy: gpsAcc,
        gps_address: gpsAddress,
        timestamp: new Date().toISOString(),
        // NOTE: We do NOT log actual coordinates to prevent sensitive data in audit logs
        coordinates_submitted: true,
      }
    );
  }

  return createdResponse(record, 'Attendance submitted successfully');
});
