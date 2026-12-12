import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { generateToken, extractTokenFromHeader, verifyTokenIgnoreExpiration } from '@/lib/auth';
import { refreshTokenSchema } from '@/utils/validators';
import { successResponse, unauthorizedResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { checkRateLimit, getRateLimitKey } from '@/utils/rateLimit';
import { authRecoveryService } from '@/services/authRecoveryService';
import { isMissingDeletedAtColumnError } from '@/lib/userSoftDelete';
import { logger } from '@/utils/logger';
import { activityLogService } from '@/services/activityLogService';

// OPTIONS /api/auth/refresh - Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// POST /api/auth/refresh - Rotate refresh token and issue a new access token
// Expects refreshToken in request body (from sessionStorage)

export const POST = withErrorHandler(async (request: NextRequest) => {
  const rlResponse = checkRateLimit(getRateLimitKey(request, 'refresh-token'), {
    limit: 50,
    windowMs: 60 * 60 * 1000,
  });
  if (rlResponse) return rlResponse as NextResponse;

  let providedRefreshToken: string | null = null;

  try {
    const body = await request.json();
    const parsed = refreshTokenSchema.parse(body);
    providedRefreshToken = parsed.refreshToken || null;
  } catch {
    // Invalid or missing refreshToken
  }

  if (!providedRefreshToken) {
    return unauthorizedResponse('Refresh token is required in request body');
  }

  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || request.headers.get('x-real-ip')
    || undefined;
  const userAgent = request.headers.get('user-agent') || undefined;

  let rotated;
  try {
    rotated = await authRecoveryService.rotateRefreshToken(providedRefreshToken, { ip, userAgent });
  } catch {
    return unauthorizedResponse('Invalid or expired refresh token');
  }

  let { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, email, username, role, preferred_language, deleted_at')
    .eq('id', rotated.userId)
    .single();

  if (
    error &&
    (isMissingDeletedAtColumnError(error) ||
      error.code === '42703' ||
      error.code === 'PGRST204' ||
      error.message?.includes('preferred_language'))
  ) {
    const missingDeletedAt = isMissingDeletedAtColumnError(error);
    const fallbackSelect = missingDeletedAt
      ? 'id, email, username, role'
      : 'id, email, username, role, deleted_at';
    const fallback = await supabaseAdmin
      .from('users')
      .select(fallbackSelect)
      .eq('id', rotated.userId)
      .single();
    user = fallback.data
      ? {
          ...(fallback.data as any),
          preferred_language: (fallback.data as any).preferred_language ?? 'en',
          deleted_at: missingDeletedAt ? null : (fallback.data as any).deleted_at ?? null,
        }
      : null;
    error = fallback.error;
  }

  if (error || !user || user.deleted_at) {
    return unauthorizedResponse('User not found');
  }

  // Verify signature of previous access token (even if expired) to enforce role immutability
  // and preserve the user's selected tenant in multi-tenant accounts (Req 6.3, 6.6).
  const authHeader = request.headers.get('authorization');
  const oldToken = extractTokenFromHeader(authHeader ?? undefined);
  const decoded = oldToken ? verifyTokenIgnoreExpiration(oldToken) : null;
  const trustedPriorToken = decoded && decoded.userId === user.id ? decoded : null;

  if (trustedPriorToken && trustedPriorToken.role !== user.role) {
    logger.warn('Role mismatch detected in token refresh', { userId: user.id, oldRole: trustedPriorToken.role, newRole: user.role });
    
    // Task 20.2: Log role mismatch attempt as potential escalation
    try {
      const escalationRoles = ['admin', 'coordinator', 'supervisor', 'staff_training_coordinator', 'staff_inventory_manager', 'local_admin', 'super_admin'];
      const isEscalationAttempt = escalationRoles.includes(user.role) && !escalationRoles.includes(trustedPriorToken.role);
      
      const action = isEscalationAttempt ? 'role_escalation_attempt' : 'role_mismatch';
      
      await activityLogService.logAction(
        user.id,
        action,
        'auth',
        user.id,
        {
          userId: user.id,
          oldRole: trustedPriorToken.role,
          newRole: user.role,
          timestamp: new Date().toISOString(),
          ip,
          userAgent,
          reason: isEscalationAttempt ? 'Attempted privilege escalation' : 'Role changed between tokens',
          status: 'failure',
        },
        request,
        trustedPriorToken.tenantId === 'platform' ? undefined : trustedPriorToken.tenantId
      );
    } catch (logError) {
      logger.error('Failed to log role mismatch attempt', { error: String(logError), userId: user.id });
    }
    
    return unauthorizedResponse('Token refresh failed: role changed');
  }

  // Resolve tenantId from users_tenants (canonical schema — users has no tenant_id column).
  // Preserves the previously selected multi-tenant org when still active, else falls back to primary.
  let resolvedTenantId = 'platform';
  let tenantName: string | undefined;

  if (user.role !== 'super_admin') {
    const { data: memberships, error: membershipErr } = await supabaseAdmin
      .from('users_tenants')
      .select('tenant_id, is_primary, tenants(id, name, status)')
      .eq('user_id', user.id);

    if (membershipErr) {
      logger.error('Failed to resolve tenant memberships during token refresh', {
        error: membershipErr,
        userId: user.id,
      });
      return unauthorizedResponse('Unable to verify organization membership');
    }

    const normalizedMemberships = (memberships || []).map((row: any) => {
      const joined = Array.isArray(row.tenants) ? row.tenants[0] : row.tenants;
      return {
        tenantId: row.tenant_id as string,
        isPrimary: Boolean(row.is_primary),
        name: joined?.name as string | undefined,
        status: joined?.status as string | undefined,
      };
    });

    const activeMemberships = normalizedMemberships.filter(
      (m) => m.tenantId && (!m.status || m.status === 'active')
    );

    const priorTenantId = trustedPriorToken?.tenantId;
    const matchedPrior =
      priorTenantId && priorTenantId !== 'platform'
        ? activeMemberships.find((m) => m.tenantId.toLowerCase() === priorTenantId.toLowerCase())
        : undefined;

    const chosen =
      matchedPrior ||
      activeMemberships.find((m) => m.isPrimary) ||
      activeMemberships[0];

    if (!chosen) {
      return unauthorizedResponse('No active organization assigned to this account');
    }

    resolvedTenantId = chosen.tenantId;
    tenantName = chosen.name;

    if (!tenantName) {
      const { data: activeTenant } = await supabaseAdmin
        .from('tenants')
        .select('name, status')
        .eq('id', resolvedTenantId)
        .maybeSingle();
      if (activeTenant?.status && activeTenant.status !== 'active') {
        return unauthorizedResponse('Organization is no longer active');
      }
      tenantName = activeTenant?.name;
    }
  }

  // Task 20.2: Log successful token refresh with role verification
  try {
    await activityLogService.logAction(
      user.id,
      'token_refreshed',
      'auth',
      user.id,
      {
        userId: user.id,
        role: user.role,
        roleVerified: true,
        tenantId: resolvedTenantId,
        timestamp: new Date().toISOString(),
        ip,
        userAgent,
        status: 'success',
      },
      request,
      resolvedTenantId === 'platform' ? undefined : resolvedTenantId
    );
  } catch (logError) {
    logger.debug('Failed to log token refresh', { error: String(logError), userId: user.id });
  }

  const token = generateToken({
    userId: user.id,
    email: user.email,
    role: user.role,
    tenantId: resolvedTenantId,
  });

  const response = NextResponse.json({
    success: true,
    data: {
      token,
      refreshToken: rotated.token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        role: user.role,
        preferred_language: user.preferred_language === 'fil' ? 'fil' : 'en',
        tenantId: resolvedTenantId,
        ...(tenantName ? { tenantName } : {}),
      },
    },
    message: 'Token refreshed successfully',
  });

  return response;
});
