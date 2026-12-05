import { NextRequest } from 'next/server';
import { handleOptionsRequest, corsResponse } from '@/middleware/cors';
import { requireAuthAsync } from '@/middleware/auth';
import { MessengerService, MessengerError } from '@/services/messengerService';
import { logger } from '@/utils/logger';
import { errorResponse, successResponse } from '@/utils/responses';

export function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * POST /api/messages/[conversationId]/unsend
 * Soft unsend a message within 15 minutes
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  try {
    const auth = await requireAuthAsync(request);
    if ('error' in auth) {
      return corsResponse(auth.error, request);
    }

    const { conversationId } = await params;
    const { userId, tenantId, role } = auth.user;
    const body = await request.json();
    const { messageId } = body;

    if (!messageId || typeof messageId !== 'string') {
      return corsResponse(errorResponse('messageId is required', 400), request);
    }

    const result = await MessengerService.unsendMessage(
      conversationId,
      messageId,
      userId,
      tenantId,
      role
    );
    return corsResponse(successResponse(result), request);
  } catch (error: any) {
    logger.error('Error unsending message', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to unsend message';
    return corsResponse(errorResponse(message, status), request);
  }
}
