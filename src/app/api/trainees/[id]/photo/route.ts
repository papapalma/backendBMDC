/**
 * POST /api/trainees/[id]/photo
 *
 * Upload a trainee profile picture (used during pending self-registration via X-Upload-Token,
 * or by authenticated trainee/admin JWT). Stores optimized JPEG + WebP thumbnail under
 * /uploads/{tenantId}/images/trainees/ and updates trainees.photo_path & thumbnail_path.
 */
import { NextRequest } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import sharp from 'sharp';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { requireTenantContext } from '@/middleware/tenantContext';
import { handleOptionsRequest, corsResponse } from '@/middleware/cors';
import { verifyUploadToken } from '@/lib/auth/jwt';
import {
  getImageDir,
  getImageThumbnailDir,
  initTenantDirectories,
  validateTenantId,
} from '@/lib/fileStorage';
import { detectCompressionBomb } from '@/lib/security/decompression-bomb';
import { logger } from '@/utils/logger';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // 5 MB

function hasValidImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: traineeId } = await params;
    const formData = await request.formData();
    const file = formData.get('file') as File | null;

    if (!file || typeof file === 'string') {
      return corsResponse({ error: 'Profile picture file is required' }, request, { status: 400 });
    }

    if (!ALLOWED_TYPES.has(file.type)) {
      return corsResponse(
        { error: 'Profile picture must be a JPEG, PNG, or WebP image' },
        request,
        { status: 400 }
      );
    }

    const { data: trainee, error: traineeError } = await supabaseAdmin
      .from('trainees')
      .select('id, tenant_id, registration_status, user_id')
      .eq('id', traineeId)
      .single();

    if (traineeError || !trainee) {
      return corsResponse({ error: 'Trainee not found' }, request, { status: 404 });
    }

    let tenantId = trainee.tenant_id as string;

    const explicitUploadToken =
      request.headers.get('x-upload-token') || request.headers.get('X-Upload-Token');

    if (explicitUploadToken) {
      const verified = verifyUploadToken(explicitUploadToken);
      if (
        !verified ||
        verified.traineeId !== traineeId ||
        verified.tenantId !== trainee.tenant_id ||
        trainee.registration_status !== 'pending'
      ) {
        return corsResponse(
          { error: 'Unauthorized: Valid upload token required' },
          request,
          { status: 401 }
        );
      }
      tenantId = verified.tenantId;
    } else {
      const ctxResult = requireTenantContext(request);
      if (!ctxResult.error && ctxResult.context) {
        if (trainee.tenant_id !== ctxResult.context.tenantId && !ctxResult.context.isSuperAdmin) {
          return corsResponse({ error: 'Unauthorized' }, request, { status: 403 });
        }
        // Trainees may only update their own photo
        if (
          ctxResult.context.role === 'trainee' &&
          trainee.user_id &&
          trainee.user_id !== ctxResult.context.userId
        ) {
          return corsResponse({ error: 'Forbidden' }, request, { status: 403 });
        }
      } else {
        return corsResponse({ error: 'Unauthorized' }, request, { status: 401 });
      }
    }

    validateTenantId(tenantId);

    const rawBuffer = Buffer.from(await file.arrayBuffer());
    if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_PHOTO_BYTES) {
      return corsResponse(
        { error: 'Profile picture must be between 1 byte and 5 MB' },
        request,
        { status: 400 }
      );
    }

    if (!hasValidImageMagicBytes(rawBuffer)) {
      return corsResponse(
        { error: 'Invalid image file signature. Please upload a valid JPEG, PNG, or WebP photo.' },
        request,
        { status: 400 }
      );
    }

    const bombCheck = await detectCompressionBomb(rawBuffer, file.type, file.name);
    if (bombCheck.isBomb) {
      return corsResponse(
        { error: `Image rejected: ${bombCheck.reason}` },
        request,
        { status: 400 }
      );
    }

    await initTenantDirectories(tenantId);

    const imageDir = getImageDir(tenantId, 'trainees');
    const thumbDir = getImageThumbnailDir(tenantId, 'trainees');
    await fs.mkdir(imageDir, { recursive: true });
    await fs.mkdir(thumbDir, { recursive: true });

    const baseName = `trainee_${traineeId}_${Date.now()}`;
    const photoFileName = `${baseName}.jpg`;
    const thumbFileName = `${baseName}.webp`;

    const optimizedPhoto = await sharp(rawBuffer)
      .rotate()
      .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toBuffer();

    const thumbBuffer = await sharp(optimizedPhoto)
      .resize({ width: 200, height: 200, fit: 'cover' })
      .webp({ quality: 80 })
      .toBuffer();

    await fs.writeFile(path.join(imageDir, photoFileName), optimizedPhoto);
    await fs.writeFile(path.join(thumbDir, thumbFileName), thumbBuffer);

    const photoPath = `/uploads/${tenantId}/images/trainees/${photoFileName}`;
    const thumbnailPath = `/uploads/${tenantId}/images/trainees/thumbnails/${thumbFileName}`;

    const { error: updateErr } = await supabaseAdmin
      .from('trainees')
      .update({ photo_path: photoPath, thumbnail_path: thumbnailPath })
      .eq('id', traineeId);

    if (updateErr) {
      logger.error('[TRAINEE_PHOTO] Failed to update trainee photo_path', {
        traineeId,
        error: updateErr.message,
      });
      return corsResponse({ error: 'Failed to save profile picture' }, request, { status: 500 });
    }

    return corsResponse(
      {
        success: true,
        data: { photo_path: photoPath, thumbnail_path: thumbnailPath },
        message: 'Profile picture uploaded successfully',
      },
      request,
      { status: 201 }
    );
  } catch (err: any) {
    logger.error('[TRAINEE_PHOTO] Upload error', { error: err?.message });
    return corsResponse(
      { error: err?.message || 'Failed to upload profile picture' },
      request,
      { status: 500 }
    );
  }
}
