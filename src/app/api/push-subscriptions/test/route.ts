/**
 * POST /api/push-subscriptions/test
 *
 * Sends a real Web Push test notification to the authenticated caller's
 * registered device subscription(s) in their tenant and returns exact
 * delivery diagnostics so mobile PWA push issues can be verified in 1 tap.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireTenantContext } from '@/middleware/tenantContext';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { checkRateLimit, getRateLimitKey } from '@/utils/rateLimit';
import { forbiddenResponse, successResponse } from '@/utils/responses';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  getVapidPublicKey,
  parseStoredSubscription,
  sendPushNotificationToUser,
} from '@/services/pushService';

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const POST = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId } = ctxResult.context;
  if (!userId) {
    return forbiddenResponse('User context required');
  }

  const rlResponse = checkRateLimit(getRateLimitKey(request, `push-test:${userId}`), {
    limit: 5,
    windowMs: 60 * 1000,
  });
  if (rlResponse) return rlResponse as NextResponse;

  const vapidConfigured = Boolean(getVapidPublicKey() && process.env.VAPID_PRIVATE_KEY);

  const { data: rows } = await supabaseAdmin
    .from('push_subscriptions')
    .select('id, subscription')
    .eq('user_id', userId)
    .eq('tenant_id', tenantId);

  const activeSubscriptions = (rows || []).filter((row: any) => {
    const parsed = parseStoredSubscription(row?.subscription);
    return Boolean(parsed && parsed.isActive !== false);
  }).length;

  if (!vapidConfigured) {
    return successResponse(
      {
        sent: 0,
        failed: 0,
        removed: 0,
        activeSubscriptions,
        vapidConfigured: false,
        errors: ['Server VAPID keys are not configured'],
      },
      'VAPID keys not configured on server'
    );
  }

  if (activeSubscriptions === 0) {
    return successResponse(
      {
        sent: 0,
        failed: 0,
        removed: 0,
        activeSubscriptions: 0,
        vapidConfigured: true,
        errors: ['No active push subscription registered for this account'],
      },
      'No active device subscription found'
    );
  }

  const batch = await sendPushNotificationToUser(userId, tenantId, {
    title: 'BMDC Test Notification',
    body: 'Push notifications are working on this device!',
    tag: `bmdc-push-test-${Date.now()}`,
    url: '/settings',
    data: {
      type: 'test',
      sentAt: new Date().toISOString(),
    },
  });

  const errors = batch.results
    .filter((r) => !r.success && r.error)
    .map((r) => (r.statusCode ? `[${r.statusCode}] ${r.error}` : r.error!));

  return successResponse(
    {
      sent: batch.sent,
      failed: batch.failed,
      removed: batch.removed,
      activeSubscriptions,
      vapidConfigured: true,
      errors,
    },
    batch.sent > 0
      ? `Test notification sent to ${batch.sent} device(s)`
      : 'Test notification failed to deliver'
  );
});
