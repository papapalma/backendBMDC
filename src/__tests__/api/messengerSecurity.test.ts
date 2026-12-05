/**
 * Route-level adversarial security tests for SSE stream, single-use tickets,
 * recipient-array stripping, tenant enforcement, and Super Admin exclusion.
 */
import { NextRequest } from 'next/server';

const mockAuthenticateUser = jest.fn();
const mockRequireAuthAsync = jest.fn();

jest.mock('@/middleware/auth', () => ({
  authenticateUser: (...args: any[]) => mockAuthenticateUser(...args),
  requireAuthAsync: (...args: any[]) => mockRequireAuthAsync(...args),
}));

jest.mock('@/lib/userSoftDelete', () => ({
  isUserSoftDeleted: jest.fn().mockResolvedValue(false),
  isMissingDeletedAtColumnError: jest.fn().mockReturnValue(false),
}));

import { GET as streamGET } from '@/app/api/messages/stream/route';
import { POST as ticketPOST } from '@/app/api/messages/stream/ticket/route';
import { POST as pinPOST } from '@/app/api/messages/[conversationId]/pin/route';
import {
  MessengerService,
  messengerEvents,
  clearMessengerCaches,
} from '@/services/messengerService';

const TENANT_A = '194876de-a68c-4d33-8f80-c0978e5d44b3';
const TENANT_B = '294876de-a68c-4d33-8f80-c0978e5d44b4';
const USER_A = '11111111-1111-4111-8111-111111111102';
const USER_B = '11111111-1111-4111-8111-111111111105';
const SUPER_ADMIN_ID = '11111111-1111-4111-8111-111111111101';

describe('Messenger SSE & Ticket Route Security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearMessengerCaches();
  });

  it('rejects raw ?token= query parameter on /api/messages/stream with 401', async () => {
    const req = new NextRequest('http://localhost:3003/api/messages/stream?token=leaked-jwt');
    const res = await streamGET(req);
    expect(res.status).toBe(401);
  });

  it('blocks super_admin from minting a stream ticket with 403', async () => {
    mockRequireAuthAsync.mockResolvedValueOnce({
      user: { userId: SUPER_ADMIN_ID, tenantId: 'platform', role: 'super_admin' },
    });
    const req = new NextRequest('http://localhost:3003/api/messages/stream/ticket', {
      method: 'POST',
    });
    const res = await ticketPOST(req);
    expect(res.status).toBe(403);
  });

  it('consumes single-use ticket, enforces tenant isolation, strips recipients, and streams conversation_read', async () => {
    mockRequireAuthAsync.mockResolvedValueOnce({
      user: { userId: USER_A, tenantId: TENANT_A, role: 'local_admin' },
    });

    const ticketRes = await ticketPOST(
      new NextRequest('http://localhost:3003/api/messages/stream/ticket', { method: 'POST' })
    );
    expect(ticketRes.status).toBe(200);
    const ticketBody = await ticketRes.json();
    const ticket = ticketBody.data.ticket;
    expect(ticket).toMatch(/^([0-9a-f]{48}|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i);

    const abortController = new AbortController();
    const streamReq = new NextRequest(
      `http://localhost:3003/api/messages/stream?ticket=${ticket}`,
      { signal: abortController.signal }
    );
    const streamRes = await streamGET(streamReq);
    expect(streamRes.status).toBe(200);

    // Replay of the exact same ticket must fail with 401
    const replayRes = await streamGET(
      new NextRequest(`http://localhost:3003/api/messages/stream?ticket=${ticket}`)
    );
    expect(replayRes.status).toBe(401);

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();

    // 1. Initial connected chunk
    const connectedChunk = await reader.read();
    expect(decoder.decode(connectedChunk.value)).toContain('event: connected');

    // 2. Emit cross-tenant event (even if USER_A were listed) -> MUST NOT be delivered
    messengerEvents.emit('new_message', {
      conversationId: 'conv-other-tenant',
      tenantId: TENANT_B,
      message: { id: 'm-leak', content: 'Cross-tenant secret' },
      recipients: [USER_A],
    });

    // 3. Emit legitimate same-tenant new_message -> delivered WITHOUT recipients/tenantId
    messengerEvents.emit('new_message', {
      conversationId: 'conv-a',
      tenantId: TENANT_A,
      message: { id: 'm-ok', content: 'Private hello' },
      recipients: [USER_A, USER_B],
    });

    const msgChunk = await reader.read();
    const msgText = decoder.decode(msgChunk.value);
    expect(msgText).toContain('event: new_message');
    expect(msgText).toContain('Private hello');
    expect(msgText).not.toContain('Cross-tenant secret');
    expect(msgText).not.toContain('recipients');
    expect(msgText).not.toContain(USER_B);

    // 4. Emit conversation_read -> delivered cleanly without recipients
    messengerEvents.emit('conversation_read', {
      conversationId: 'conv-a',
      tenantId: TENANT_A,
      userId: USER_B,
      lastReadAt: '2026-12-01T12:00:00.000Z',
      recipients: [USER_A, USER_B],
    });

    const readChunk = await reader.read();
    const readText = decoder.decode(readChunk.value);
    expect(readText).toContain('event: conversation_read');
    expect(readText).toContain('2026-12-01T12:00:00.000Z');
    expect(readText).not.toContain('recipients');

    // 5. Emit message_pin -> delivered cleanly without recipients/tenantId
    messengerEvents.emit('message_pin', {
      conversationId: 'conv-a',
      tenantId: TENANT_A,
      messageId: 'm-ok',
      isPinned: true,
      message: { id: 'm-ok', isPinned: true, content: 'Private hello' },
      recipients: [USER_A, USER_B],
    });

    const pinChunk = await reader.read();
    const pinText = decoder.decode(pinChunk.value);
    expect(pinText).toContain('event: message_pin');
    expect(pinText).toContain('"isPinned":true');
    expect(pinText).not.toContain('recipients');
    expect(pinText).not.toContain(USER_B);

    abortController.abort();
    await reader.cancel();
  });

  it('validates messageId and pinned boolean on POST /api/messages/[conversationId]/pin', async () => {
    mockRequireAuthAsync.mockResolvedValue({
      user: { userId: USER_A, tenantId: TENANT_A, role: 'local_admin' },
    });

    const badMsgRes = await pinPOST(
      new NextRequest('http://localhost:3003/api/messages/conv-a/pin', {
        method: 'POST',
        body: JSON.stringify({ pinned: true }),
      }),
      { params: Promise.resolve({ conversationId: 'conv-a' }) }
    );
    expect(badMsgRes.status).toBe(400);

    const badPinnedRes = await pinPOST(
      new NextRequest('http://localhost:3003/api/messages/conv-a/pin', {
        method: 'POST',
        body: JSON.stringify({ messageId: 'm-1', pinned: 'yes' }),
      }),
      { params: Promise.resolve({ conversationId: 'conv-a' }) }
    );
    expect(badPinnedRes.status).toBe(400);
  });

  it('rejects Bearer stream requests from super_admin with 403', async () => {
    mockAuthenticateUser.mockResolvedValueOnce({
      userId: SUPER_ADMIN_ID,
      tenantId: 'platform',
      role: 'super_admin',
    });
    const req = new NextRequest('http://localhost:3003/api/messages/stream', {
      headers: { Authorization: 'Bearer valid-super-admin-jwt' },
    });
    const res = await streamGET(req);
    expect(res.status).toBe(403);
  });
});
