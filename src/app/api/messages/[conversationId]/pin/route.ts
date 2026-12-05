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
 * POST /api/messages/[conversationId]/pin
 * Pin or unpin a message within a conversation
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
    const { messageId, pinned } = body ?? {};

    if (!messageId || typeof messageId !== 'string') {
      return corsResponse(errorResponse('messageId is required', 400), request);
    }

    if (typeof pinned !== 'boolean') {
      return corsResponse(errorResponse('pinned boolean is required', 400), request);
    }

    const result = await MessengerService.setMessagePinned(
      conversationId,
      messageId,
      pinned,
      userId,
      tenantId,
      role
    );

    return corsResponse(successResponse(result), request);
  } catch (error: any) {
    logger.error('Error updating message pin status', { error });
    const isMessengerErr =
      error instanceof MessengerError ||
      (error && typeof error === 'object' && error.name === 'MessengerError');
    const status =
      isMessengerErr && typeof error.statusCode === 'number' ? error.statusCode : 500;
    const message =
      isMessengerErr && typeof error.message === 'string'
        ? error.message
        : 'Failed to update pinned message';
    return corsResponse(errorResponse(message, status), request);
  }
}
