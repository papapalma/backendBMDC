import { NextRequest, NextResponse } from 'next/server';
import { handleOptionsRequest, addCorsHeaders } from '@/middleware/cors';
import { authenticateUser } from '@/middleware/auth';
import { isValidUuid, messengerEvents, MessengerService } from '@/services/messengerService';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

/**
 * GET /api/messages/stream
 * Server-Sent Events (SSE) real-time feed authenticated via single-use ticket
 * or full Bearer auth (with revocation + soft-delete verification).
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  // Security: Reject legacy raw JWT in URL query params (prevents token leakage in logs/referrer)
  if (searchParams.has('token')) {
    return new Response(
      'Unauthorized: Raw token query parameter is not accepted; request a one-time stream ticket',
      { status: 401 }
    );
  }

  let userId: string | null = null;
  let userTenantId: string | null = null;
  let userRole: string | null = null;

  const ticket = searchParams.get('ticket');
  if (ticket) {
    const entry = await MessengerService.consumeStreamTicket(ticket);
    if (!entry) {
      return new Response('Unauthorized: Invalid or expired stream ticket', { status: 401 });
    }
    userId = entry.userId;
    userTenantId = entry.tenantId;
    userRole = entry.role;
  } else {
    const payload = await authenticateUser(request);
    if (!payload) {
      return new Response('Unauthorized: Authentication required', { status: 401 });
    }
    userId = payload.userId;
    userTenantId = payload.tenantId;
    userRole = payload.role;
  }

  if (userRole === 'super_admin') {
    return new Response('Forbidden: Messenger is disabled for Super Admin accounts', {
      status: 403,
    });
  }

  if (!userId || !isValidUuid(userTenantId)) {
    return new Response('Forbidden: Valid organization tenant context is required', { status: 403 });
  }

  const encoder = new TextEncoder();
  const currentUserId = userId;
  const currentTenantId = userTenantId;
  let cleanupRef: (() => void) | null = null;

  const isScopedToUser = (data: { tenantId?: string; recipients?: string[] }): boolean => {
    if (!Array.isArray(data.recipients) || !data.recipients.includes(currentUserId)) {
      return false;
    }
    if (data.tenantId && data.tenantId.toLowerCase() !== currentTenantId.toLowerCase()) {
      return false;
    }
    return true;
  };

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let heartbeatInterval: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeatInterval) {
          clearInterval(heartbeatInterval);
          heartbeatInterval = null;
        }
        messengerEvents.off('new_message', onNewMessage);
        messengerEvents.off('message_unsend', onMessageUnsend);
        messengerEvents.off('message_pin', onMessagePin);
        messengerEvents.off('conversation_read', onConversationRead);
      };
      cleanupRef = cleanup;

      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      safeEnqueue(`retry: 3000\nevent: connected\ndata: ${JSON.stringify({ userId: currentUserId })}\n\n`);

      // Strip internal recipients + tenantId from emitted SSE payloads
      const onNewMessage = (data: {
        conversationId: string;
        tenantId?: string;
        message: any;
        recipients: string[];
      }) => {
        if (isScopedToUser(data)) {
          safeEnqueue(
            `event: new_message\ndata: ${JSON.stringify({
              conversationId: data.conversationId,
              message: data.message,
            })}\n\n`
          );
        }
      };

      const onMessageUnsend = (data: {
        conversationId: string;
        tenantId?: string;
        messageId: string;
        recipients?: string[];
      }) => {
        if (isScopedToUser(data)) {
          safeEnqueue(
            `event: message_unsend\ndata: ${JSON.stringify({
              conversationId: data.conversationId,
              messageId: data.messageId,
            })}\n\n`
          );
        }
      };

      const onMessagePin = (data: {
        conversationId: string;
        tenantId?: string;
        messageId: string;
        isPinned: boolean;
        message: any;
        recipients?: string[];
      }) => {
        if (isScopedToUser(data)) {
          safeEnqueue(
            `event: message_pin\ndata: ${JSON.stringify({
              conversationId: data.conversationId,
              messageId: data.messageId,
              isPinned: data.isPinned,
              message: data.message,
            })}\n\n`
          );
        }
      };

      const onConversationRead = (data: {
        conversationId: string;
        tenantId?: string;
        userId: string;
        lastReadAt: string;
        recipients?: string[];
      }) => {
        if (isScopedToUser(data)) {
          safeEnqueue(
            `event: conversation_read\ndata: ${JSON.stringify({
              conversationId: data.conversationId,
              userId: data.userId,
              lastReadAt: data.lastReadAt,
            })}\n\n`
          );
        }
      };

      messengerEvents.on('new_message', onNewMessage);
      messengerEvents.on('message_unsend', onMessageUnsend);
      messengerEvents.on('message_pin', onMessagePin);
      messengerEvents.on('conversation_read', onConversationRead);

      heartbeatInterval = setInterval(() => {
        safeEnqueue(': heartbeat\n\n');
      }, 15000);

      request.signal.addEventListener('abort', cleanup);
    },
    cancel() {
      cleanupRef?.();
    },
  });

  const origin = request.headers.get('origin');
  const response = new NextResponse(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Content-Encoding': 'none',
    },
  });

  return origin ? addCorsHeaders(response, origin) : response;
}
