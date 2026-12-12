import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';

const mockRotateRefreshToken = jest.fn();
const mockLogAction = jest.fn();
const mockFrom = jest.fn();

jest.mock('@/services/authRecoveryService', () => ({
  authRecoveryService: {
    rotateRefreshToken: (...args: any[]) => mockRotateRefreshToken(...args),
  },
}));

jest.mock('@/services/activityLogService', () => ({
  activityLogService: {
    logAction: (...args: any[]) => mockLogAction(...args),
  },
}));

jest.mock('@/utils/rateLimit', () => ({
  checkRateLimit: jest.fn(() => null),
  getRateLimitKey: jest.fn(() => 'test-key'),
}));

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

import { POST } from './route';

describe('POST /api/auth/refresh', () => {
  const JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-unit-tests';

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = JWT_SECRET;
  });

  function makeChain(result: { data: any; error?: any }) {
    const chain: any = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      single: jest.fn().mockResolvedValue(result),
      maybeSingle: jest.fn().mockResolvedValue(result),
    };
    return chain;
  }

  it('preserves selected multi-tenant org from an expired access token and returns full user metadata', async () => {
    const expiredJwt = jwt.sign(
      {
        userId: 'user-1',
        email: 'staff@bmdc.ph',
        role: 'local_admin',
        tenantId: 'tenant-secondary',
        jti: 'old-jti',
      },
      JWT_SECRET,
      { expiresIn: -60 }
    );

    mockRotateRefreshToken.mockResolvedValue({
      userId: 'user-1',
      token: 'rotated-refresh-tok',
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'users') {
        return {
          select: jest.fn().mockImplementation((cols: string) => {
            if (cols.includes('tenant_id')) {
              return {
                eq: jest.fn().mockReturnThis(),
                single: jest.fn().mockResolvedValue({
                  data: null,
                  error: { code: '42703', message: 'column users.tenant_id does not exist' },
                }),
              };
            }
            return {
              eq: jest.fn().mockReturnThis(),
              single: jest.fn().mockResolvedValue({
                data: {
                  id: 'user-1',
                  email: 'staff@bmdc.ph',
                  username: 'staff_user',
                  role: 'local_admin',
                  preferred_language: 'fil',
                  deleted_at: null,
                },
                error: null,
              }),
            };
          }),
        };
      }
      if (table === 'users_tenants') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockResolvedValue({
            data: [
              {
                tenant_id: 'tenant-primary',
                is_primary: true,
                tenants: { id: 'tenant-primary', name: 'Primary Center', status: 'active' },
              },
              {
                tenant_id: 'tenant-secondary',
                is_primary: false,
                tenants: { id: 'tenant-secondary', name: 'Secondary Center', status: 'active' },
              },
            ],
            error: null,
          }),
        };
      }
      return makeChain({ data: null, error: null });
    });

    const req = new NextRequest('http://localhost:3003/api/auth/refresh', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({ refreshToken: 'valid-old-refresh-token' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.refreshToken).toBe('rotated-refresh-tok');
    expect(body.data.user.tenantId).toBe('tenant-secondary');
    expect(body.data.user.tenantName).toBe('Secondary Center');
    expect(body.data.user.preferred_language).toBe('fil');

    const decodedNew = jwt.verify(body.data.token, JWT_SECRET) as any;
    expect(decodedNew.tenantId).toBe('tenant-secondary');
  });

  it('rejects refresh with 401 when user role changed even if previous JWT is expired', async () => {
    const expiredTraineeJwt = jwt.sign(
      {
        userId: 'user-2',
        email: 'trainee@bmdc.ph',
        role: 'trainee',
        tenantId: 'tenant-1',
        jti: 'old-jti',
      },
      JWT_SECRET,
      { expiresIn: -3600 }
    );

    mockRotateRefreshToken.mockResolvedValue({
      userId: 'user-2',
      token: 'rotated-tok',
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    mockFrom.mockImplementation(() =>
      makeChain({
        data: {
          id: 'user-2',
          email: 'trainee@bmdc.ph',
          username: 'escalated',
          role: 'local_admin',
          tenant_id: 'tenant-1',
          preferred_language: 'en',
          deleted_at: null,
        },
        error: null,
      })
    );

    const req = new NextRequest('http://localhost:3003/api/auth/refresh', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${expiredTraineeJwt}`,
      },
      body: JSON.stringify({ refreshToken: 'valid-refresh-token' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
  });
});
