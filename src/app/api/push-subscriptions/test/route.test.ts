import { NextRequest } from 'next/server';

const mockRequireTenantContext = jest.fn();
const mockFrom = jest.fn();
const mockSendPushToUser = jest.fn();

jest.mock('@/middleware/tenantContext', () => ({
  requireTenantContext: (...args: any[]) => mockRequireTenantContext(...args),
}));

jest.mock('@/utils/rateLimit', () => ({
  checkRateLimit: jest.fn(() => null),
  getRateLimitKey: jest.fn(() => 'test-push-key'),
}));

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

jest.mock('@/services/pushService', () => ({
  getVapidPublicKey: () => process.env.VAPID_PUBLIC_KEY || null,
  parseStoredSubscription: (raw: any) =>
    raw?.endpoint ? { ...raw, isActive: raw.isActive !== false } : null,
  sendPushNotificationToUser: (...args: any[]) => mockSendPushToUser(...args),
}));

import { POST } from './route';

describe('POST /api/push-subscriptions/test', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.VAPID_PUBLIC_KEY = 'test-pub';
    process.env.VAPID_PRIVATE_KEY = 'test-priv';
    mockRequireTenantContext.mockReturnValue({
      context: {
        userId: 'user-1',
        tenantId: 'tenant-1',
        role: 'trainee',
      },
    });
  });

  it('dispatches a test push notification to the authenticated user and reports delivery counts', async () => {
    mockFrom.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      then: (resolve: any) =>
        resolve({
          data: [
            {
              id: 'sub-1',
              subscription: {
                endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
                keys: { auth: 'a', p256dh: 'p' },
                isActive: true,
              },
            },
          ],
          error: null,
        }),
    });

    mockSendPushToUser.mockResolvedValue({
      sent: 1,
      failed: 0,
      removed: 0,
      results: [{ success: true, subscriptionId: 'sub-1' }],
    });

    const req = new NextRequest('https://bmdc.online/api/push-subscriptions/test', {
      method: 'POST',
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.sent).toBe(1);
    expect(body.data.activeSubscriptions).toBe(1);
    expect(body.data.vapidConfigured).toBe(true);
    expect(mockSendPushToUser).toHaveBeenCalledWith(
      'user-1',
      'tenant-1',
      expect.objectContaining({
        title: 'BMDC Test Notification',
        url: '/settings',
      })
    );
  });

  it('returns clear diagnostic when caller has zero registered devices', async () => {
    mockFrom.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      then: (resolve: any) => resolve({ data: [], error: null }),
    });

    const req = new NextRequest('https://bmdc.online/api/push-subscriptions/test', {
      method: 'POST',
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.sent).toBe(0);
    expect(body.data.activeSubscriptions).toBe(0);
    expect(body.data.errors[0]).toMatch(/No active push subscription/i);
    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });
});
