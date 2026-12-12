import { NextRequest } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { handleOptionsRequest, corsResponse } from '@/middleware/cors';
import { requireAuthAsync } from '@/middleware/auth';
import {
  MessengerService,
  MessengerError,
  assertNotSuperAdmin,
  enforceMessengerRateLimit,
  getPrivateAttachmentAbsolutePath,
  MAX_ATTACHMENT_NAME_LENGTH,
  validateAttachmentMagicBytes,
} from '@/services/messengerService';
import { maybeEncrypt } from '@/lib/fileEncryption';
import { logger } from '@/utils/logger';
import { errorResponse, successResponse } from '@/utils/responses';

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const ALLOWED_DOCUMENT_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt']);
const ALLOWED_EXTENSIONS = new Set([...ALLOWED_IMAGE_EXTENSIONS, ...ALLOWED_DOCUMENT_EXTENSIONS]);

export function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * POST /api/messages/upload
 * Upload a private conversation-scoped image or document attachment outside public/.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthAsync(request);
    if ('error' in auth) {
      return corsResponse(auth.error, request);
    }

    const { userId, tenantId, role } = auth.user;
    assertNotSuperAdmin(role);
    enforceMessengerRateLimit(userId, 'upload');

    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const rawConversationId = formData.get('conversationId');

    if (!file) {
      return corsResponse(errorResponse('No file provided', 400), request);
    }

    if (typeof rawConversationId !== 'string' || !rawConversationId.trim()) {
      return corsResponse(errorResponse('conversationId is required for message attachments', 400), request);
    }
    const conversationId = rawConversationId.trim();

    // Size limit: 15MB
    const maxSizeBytes = 15 * 1024 * 1024;
    if (file.size > maxSizeBytes) {
      return corsResponse(errorResponse('File exceeds 15MB size limit', 400), request);
    }

    const ext = path.extname(file.name).toLowerCase();
    if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
      return corsResponse(
        errorResponse(
          'Unsupported file type. Allowed formats: JPG, PNG, GIF, WEBP, PDF, DOC, DOCX, XLS, XLSX, TXT',
          400
        ),
        request
      );
    }

    // Verify conversation membership and fail-closed tenant isolation before reading/saving bytes
    const storageTenantId = await MessengerService.getAuthorizedConversationTenantId(
      conversationId,
      userId,
      tenantId,
      role
    );

    const rawBuffer = Buffer.from(await file.arrayBuffer());
    const magicCheck = validateAttachmentMagicBytes(rawBuffer, ext);
    if (!magicCheck.valid) {
      return corsResponse(
        errorResponse('File content does not match the declared file format', 400),
        request
      );
    }

    const isImage = ALLOWED_IMAGE_EXTENSIONS.has(ext) && magicCheck.kind === 'image';
    const safeType: 'image' | 'file' = isImage ? 'image' : 'file';

    const uniqueName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    const absolutePath = getPrivateAttachmentAbsolutePath(
      storageTenantId,
      conversationId,
      uniqueName
    );
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, maybeEncrypt(rawBuffer));

    const cleanName = path
      .basename(file.name)
      .replace(/[\r\n\t\x00-\x1f]/g, '')
      .trim()
      .slice(0, MAX_ATTACHMENT_NAME_LENGTH);

    const privateUrl = `/api/messages/${conversationId}/attachments/${uniqueName}`;

    return corsResponse(
      successResponse({
        url: privateUrl,
        type: safeType,
        name: cleanName || uniqueName,
        size: file.size,
      }),
      request
    );
  } catch (error: any) {
    logger.error('Error uploading message attachment', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to upload attachment';
    return corsResponse(errorResponse(message, status), request);
  }
}
