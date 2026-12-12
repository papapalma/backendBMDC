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
 * POST /api/messages/[conversationId]/read
 * Mark conversation as read for the authenticated participant and broadcast Seen receipt.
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

    const receipt = await MessengerService.markAsRead(conversationId, userId, tenantId, role, {
      emitEvent: true,
    });

    return corsResponse(successResponse(receipt), request);
  } catch (error: any) {
    logger.error('Error marking conversation read', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to mark conversation as read';
    return corsResponse(errorResponse(message, status), request);
  }
}
