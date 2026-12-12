import { NextRequest } from 'next/server';

const mockFrom = jest.fn();

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

jest.mock('@/lib/userSoftDelete', () => ({
  isUserSoftDeleted: jest.fn(async () => false),
  isMissingDeletedAtColumnError: jest.fn(() => false),
}));

jest.mock('@/services/pushService', () => ({
  sendPushNotificationToTargets: jest.fn(async () => ({ sent: 0, failed: 0, removed: 0, results: [] })),
}));

import { MessengerService } from './messengerService';
import { GET as streamGET, dynamic as streamDynamic } from '@/app/api/messages/stream/route';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ADMIN = '22222222-2222-4222-8222-222222222222';
const USER_TRAINEE = '33333333-3333-4333-8333-333333333333';
const CONV_GC = '44444444-4444-4444-8444-444444444444';
const CONV_DM = '55555555-5555-4555-8555-555555555555';

describe('Messenger missing chats pagination & SSE resilience', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = 'test-messenger-sse-secret-123456';
  });

  it('paginates conversation_participants past PostgREST 1,000-row cap so DMs are never dropped', async () => {
    // Page 1 returns 1,000 GC participant rows; Page 2 returns the DM participants
    const page1Rows = Array.from({ length: 1000 }, (_, i) => ({
      conversation_id: CONV_GC,
      user_id: i === 0 ? USER_ADMIN : `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`,
      joined_at: '2026-01-01T00:00:00Z',
      last_read_at: null,
    }));
    const page2Rows = [
      { conversation_id: CONV_DM, user_id: USER_ADMIN, joined_at: '2026-01-01T00:00:00Z', last_read_at: null },
      { conversation_id: CONV_DM, user_id: USER_TRAINEE, joined_at: '2026-01-01T00:00:00Z', last_read_at: null },
    ];

    let participantRangeCalls = 0;

    mockFrom.mockImplementation((table: string) => {
      if (table === 'programs') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({ data: [], error: null }),
        };
      }
      if (table === 'conversation_participants') {
        return {
          select: jest.fn().mockImplementation((cols: string) => {
            if (cols === 'conversation_id, last_read_at') {
              return {
                eq: jest.fn().mockReturnValue({
                  range: jest.fn().mockResolvedValue({
                    data: [
                      { conversation_id: CONV_GC, last_read_at: null },
                      { conversation_id: CONV_DM, last_read_at: null },
                    ],
                    error: null,
                  }),
                }),
              };
            }
            return {
              in: jest.fn().mockReturnValue({
                range: jest.fn().mockImplementation((from: number) => {
                  participantRangeCalls += 1;
                  return Promise.resolve({
                    data: from === 0 ? page1Rows : page2Rows,
                    error: null,
                  });
                }),
              }),
            };
          }),
        };
      }
      if (table === 'conversations') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          in: jest.fn().mockReturnThis(),
          order: jest.fn().mockResolvedValue({
            data: [
              {
                id: CONV_DM,
                tenant_id: TENANT_ID,
                type: 'direct',
                program_id: null,
                title: null,
                last_message_at: '2026-12-01T10:00:00Z',
                created_at: '2026-12-01T09:00:00Z',
              },
              {
                id: CONV_GC,
                tenant_id: TENANT_ID,
                type: 'program_group',
                program_id: '66666666-6666-4666-8666-666666666666',
                title: 'Welding NC II',
                last_message_at: '2026-12-01T08:00:00Z',
                created_at: '2026-12-01T07:00:00Z',
              },
            ],
            error: null,
          }),
        };
      }
      if (table === 'users') {
        return {
          select: jest.fn().mockImplementation((cols: string) => {
            // Simulate real Postgres 42703 if any code selects non-existent users.tenant_id
            if (cols.includes('tenant_id')) {
              return {
                in: jest.fn().mockResolvedValue({
                  data: null,
                  error: { code: '42703', message: 'column users.tenant_id does not exist' },
                }),
              };
            }
            return {
              in: jest.fn().mockResolvedValue({
                data: [
                  { id: USER_ADMIN, email: 'admin@bmdc.ph', username: 'admin', role: 'local_admin', deleted_at: null },
                  { id: USER_TRAINEE, email: 'juan@bmdc.ph', username: 'juan', role: 'trainee', deleted_at: null },
                ],
                error: null,
              }),
            };
          }),
        };
      }
      if (table === 'trainee_accounts' || table === 'trainees' || table === 'instructors') {
        return {
          select: jest.fn().mockReturnThis(),
          in: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({ data: [], error: null }),
          ilike: jest.fn().mockReturnThis(),
          then: (resolve: any) => resolve({ data: [], error: null }),
        };
      }
      if (table === 'messages') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          gt: jest.fn().mockReturnThis(),
          neq: jest.fn().mockReturnThis(),
          order: jest.fn().mockReturnThis(),
          limit: jest.fn().mockResolvedValue({ data: [], error: null }),
          then: (resolve: any) => resolve({ count: 0, error: null }),
        };
      }
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockResolvedValue({ data: [], error: null }),
      };
    });

    const convs = await MessengerService.listUserConversations(
      USER_ADMIN,
      TENANT_ID,
      'local_admin',
      { forceSync: true }
    );

    expect(participantRangeCalls).toBe(2);
    expect(convs.map((c: any) => c.id)).toContain(CONV_DM);
    expect(convs.map((c: any) => c.id)).toContain(CONV_GC);
  });

  it('issues stateless HMAC-signed SSE tickets that verify cleanly and reject same-worker replay', async () => {
    const ticket = MessengerService.createStreamTicket(USER_ADMIN, TENANT_ID, 'local_admin');
    expect(ticket.split('.').length).toBe(3);

    const first = await MessengerService.consumeStreamTicket(ticket);
    expect(first?.userId).toBe(USER_ADMIN);
    expect(first?.tenantId).toBe(TENANT_ID);

    // Same-worker replay must be rejected
    const replay = await MessengerService.consumeStreamTicket(ticket);
    expect(replay).toBeNull();

    // Tampered ticket must be rejected
    const tampered = await MessengerService.consumeStreamTicket(`${ticket}tamper`);
    expect(tampered).toBeNull();
  });

  it('sets force-dynamic and anti-buffering proxy headers on GET /api/messages/stream', async () => {
    expect(streamDynamic).toBe('force-dynamic');

    const ticket = MessengerService.createStreamTicket(USER_ADMIN, TENANT_ID, 'local_admin');
    const controller = new AbortController();
    const req = new NextRequest(
      `https://bmdc.online/api/messages/stream?ticket=${encodeURIComponent(ticket)}`,
      { signal: controller.signal }
    );

    const res = await streamGET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');
    expect(res.headers.get('Cache-Control')).toBe('no-cache, no-transform');

    controller.abort();
  });
});
