import fs from 'fs';
import path from 'path';

const mockSendNotification = jest.fn();
const mockSetVapidDetails = jest.fn();
const mockFrom = jest.fn();

jest.mock('web-push', () => ({
  __esModule: true,
  default: {
    setVapidDetails: (...args: any[]) => mockSetVapidDetails(...args),
    sendNotification: (...args: any[]) => mockSendNotification(...args),
  },
}));

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

import {
  sendPushNotificationToRoles,
  sendPushNotificationToTenant,
} from './pushService';
import { emitReviewAlert } from './reviewAlertService';

describe('Backend Web Push helpers & event triggers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.VAPID_PUBLIC_KEY = 'test-pub-key';
    process.env.VAPID_PRIVATE_KEY = 'test-priv-key';
    mockSendNotification.mockResolvedValue({ statusCode: 201 });
  });

  it('sendPushNotificationToRoles resolves tenant role members via users_tenants and honors excludeUserIds', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'users_tenants') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({
            data: [
              { user_id: 'admin-1', user: { id: 'admin-1', role: 'local_admin' } },
              { user_id: 'coord-1', user: { id: 'coord-1', role: 'staff_training_coordinator' } },
              { user_id: 'excluded-admin', user: { id: 'excluded-admin', role: 'local_admin' } },
              { user_id: 'trainee-1', user: { id: 'trainee-1', role: 'trainee' } },
            ],
            error: null,
          }),
        };
      }
      if (table === 'push_subscriptions') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          in: jest.fn().mockResolvedValue({
            data: [
              {
                id: 'sub-1',
                tenant_id: 'tenant-1',
                user_id: 'admin-1',
                trainee_id: null,
                subscription: {
                  endpoint: 'https://push.example/1',
                  keys: { auth: 'a', p256dh: 'p' },
                  isActive: true,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              {
                id: 'sub-2',
                tenant_id: 'tenant-1',
                user_id: 'coord-1',
                trainee_id: null,
                subscription: {
                  endpoint: 'https://push.example/2',
                  keys: { auth: 'a2', p256dh: 'p2' },
                  isActive: true,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            error: null,
          }),
          update: jest.fn().mockReturnValue({
            eq: jest.fn().mockResolvedValue({ error: null }),
          }),
        };
      }
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockResolvedValue({ data: [], error: null }),
      };
    });

    const result = await sendPushNotificationToRoles(
      'tenant-1',
      ['local_admin', 'staff_training_coordinator'],
      { title: 'Review Needed', body: '1 item flagged', url: '/registrations' },
      { excludeUserIds: ['excluded-admin'] }
    );

    expect(result.sent).toBe(2);
    expect(mockSendNotification).toHaveBeenCalledTimes(2);
  });

  it('sendPushNotificationToTenant broadcasts within tenant and skips excluded author & inactive devices', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'push_subscriptions') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({
            data: [
              {
                id: 'sub-author',
                tenant_id: 'tenant-1',
                user_id: 'author-1',
                trainee_id: null,
                subscription: {
                  endpoint: 'https://push.example/author',
                  keys: { auth: 'a', p256dh: 'p' },
                  isActive: true,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              {
                id: 'sub-trainee',
                tenant_id: 'tenant-1',
                user_id: 'trainee-1',
                trainee_id: 'tr-1',
                subscription: {
                  endpoint: 'https://push.example/trainee',
                  keys: { auth: 'a', p256dh: 'p' },
                  isActive: true,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              {
                id: 'sub-inactive',
                tenant_id: 'tenant-1',
                user_id: 'trainee-2',
                trainee_id: 'tr-2',
                subscription: {
                  endpoint: 'https://push.example/old',
                  keys: { auth: 'a', p256dh: 'p' },
                  isActive: false,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            error: null,
          }),
          update: jest.fn().mockReturnValue({
            eq: jest.fn().mockResolvedValue({ error: null }),
          }),
        };
      }
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockResolvedValue({ data: [], error: null }),
      };
    });

    const result = await sendPushNotificationToTenant(
      'tenant-1',
      { title: 'New Announcement', body: 'Holiday Notice', url: '/' },
      { excludeUserIds: ['author-1'] }
    );

    expect(result.sent).toBe(1);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe('https://push.example/trainee');
  });

  it('emitReviewAlert triggers staff push delivery with exact alert href', async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === 'users_tenants') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({
            data: [{ user_id: 'admin-1', user: { id: 'admin-1', role: 'local_admin' } }],
            error: null,
          }),
        };
      }
      if (table === 'users') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({ data: [], error: null }),
        };
      }
      if (table === 'push_subscriptions') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          in: jest.fn().mockResolvedValue({
            data: [
              {
                id: 'sub-admin',
                tenant_id: 'tenant-1',
                user_id: 'admin-1',
                trainee_id: null,
                subscription: {
                  endpoint: 'https://push.example/admin',
                  keys: { auth: 'a', p256dh: 'p' },
                  isActive: true,
                },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            error: null,
          }),
          update: jest.fn().mockReturnValue({
            eq: jest.fn().mockResolvedValue({ error: null }),
          }),
        };
      }
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockResolvedValue({ data: [], error: null }),
      };
    });

    emitReviewAlert('tenant-1', {
      id: 'cv:att-99',
      kind: 'cv',
      severity: 'flagged',
      title: 'CV Attendance Review Needed',
      description: 'Low similarity score on morning selfie',
      trainee_id: 'tr-1',
      trainee_name: 'Maria Cruz',
      href: '/programs/prog-1/attendance?date=2026-12-01&traineeId=tr-1',
      created_at: new Date().toISOString(),
    });

    // Wait briefly for fire-and-forget push promise to settle
    await new Promise((r) => setTimeout(r, 30));

    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(mockSendNotification.mock.calls[0][1]);
    expect(sentPayload.title).toBe('CV Attendance Review Needed');
    expect(sentPayload.url).toBe('/programs/prog-1/attendance?date=2026-12-01&traineeId=tr-1');
  });

  it('notificationService.ts uses valid /trainee/dashboard deep link and never broken /trainee-dashboard', () => {
    const src = fs.readFileSync(path.join(__dirname, 'notificationService.ts'), 'utf8');
    expect(src).not.toContain("'/trainee-dashboard'");
    expect(src).toContain("'/trainee/dashboard'");
  });

  it('messengerService.ts push payload does not leak raw private message content', () => {
    const src = fs.readFileSync(path.join(__dirname, 'messengerService.ts'), 'utf8');
    const pushStart = src.indexOf('sendPushNotificationToTargets(');
    expect(pushStart).toBeGreaterThan(-1);
    const pushBlock = src.slice(pushStart, pushStart + 700);
    expect(pushBlock).toContain('/messages?conversation=');
    expect(pushBlock).not.toContain('message.content');
    expect(pushBlock).not.toContain('trimmedContent');
  });
});
