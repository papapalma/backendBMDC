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
 * GET /api/messages/contacts
 * Get list of available users to start a conversation with
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuthAsync(request);
    if ('error' in auth) {
      return corsResponse(auth.error, request);
    }

    const { userId, tenantId, role } = auth.user;
    const contacts = await MessengerService.getAvailableContacts(userId, tenantId, role);

    return corsResponse(successResponse(contacts), request);
  } catch (error: any) {
    logger.error('Error fetching messenger contacts', { error });
    const isMessengerErr = error instanceof MessengerError;
    const status = isMessengerErr ? error.statusCode : 500;
    const message = isMessengerErr ? error.message : 'Failed to fetch contacts';
    return corsResponse(errorResponse(message, status), request);
  }
}
