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
 * POST /api/messages/stream/ticket
 * Mints a 30s single-use SSE stream ticket so raw JWTs never appear in EventSource URLs.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthAsync(request);
    if ('error' in auth) {
      return corsResponse(auth.error, request);
    }

    const { userId, tenantId, role } = auth.user;
    const ticket = MessengerService.createStreamTicket(userId, tenantId, role);

    return corsResponse(successResponse({ ticket, expiresInMs: 30000 }), request);
  } catch (error: any) {
    logger.error('Error creating messenger stream ticket', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to initialize stream session';
    return corsResponse(errorResponse(message, status), request);
  }
}
