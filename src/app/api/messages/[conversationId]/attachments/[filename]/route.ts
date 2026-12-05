import { NextRequest, NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import { handleOptionsRequest, corsResponse, addCorsHeaders } from '@/middleware/cors';
import { requireAuthAsync } from '@/middleware/auth';
import {
  MessengerService,
  MessengerError,
  getPrivateAttachmentAbsolutePath,
} from '@/services/messengerService';
import { maybeDecrypt } from '@/lib/fileEncryption';
import { logger } from '@/utils/logger';
import { errorResponse } from '@/utils/responses';

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain; charset=utf-8',
};

export function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * GET /api/messages/[conversationId]/attachments/[filename]
 * Serve private conversation-scoped attachment only to verified participants in the same tenant.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ conversationId: string; filename: string }> }
) {
  try {
    const auth = await requireAuthAsync(request);
    if ('error' in auth) {
      return corsResponse(auth.error, request);
    }

    const { conversationId, filename } = await params;
    const { userId, tenantId, role } = auth.user;

    const attachmentUrl = `/api/messages/${conversationId}/attachments/${filename}`;
    const access = await MessengerService.verifyAttachmentAccess(
      conversationId,
      [attachmentUrl],
      userId,
      tenantId,
      role
    );

    const absolutePath = getPrivateAttachmentAbsolutePath(
      access.tenantId,
      conversationId,
      filename
    );

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(absolutePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return corsResponse(errorResponse('Attachment not found', 404), request);
      }
      throw err;
    }

    buffer = maybeDecrypt(buffer);

    const ext = path.extname(filename).toLowerCase();
    const mimeType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const isImage = mimeType.startsWith('image/');
    const disposition = isImage
      ? `inline; filename="${filename}"`
      : `attachment; filename="${filename}"`;

    const response = new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(buffer.length),
        'Content-Disposition': disposition,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });

    const origin = request.headers.get('origin');
    return origin ? addCorsHeaders(response, origin) : response;
  } catch (error: any) {
    logger.error('Error serving private message attachment', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to fetch attachment';
    return corsResponse(errorResponse(message, status), request);
  }
}
