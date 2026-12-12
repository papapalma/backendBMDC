import { describe, it, expect, beforeEach } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET, OPTIONS } from '../route';
import { OPTIONS as COLLECTION_OPTIONS } from '../../../route';

jest.mock('@/services/traineeStatusService', () => ({
  traineeStatusService: {
    getTraineeStatusByEnrollment: jest.fn(),
  },
}));

jest.mock('@/middleware/tenantContext', () => ({
  requireTenantContext: jest.fn(),
}));

jest.mock('@/middleware/errorHandler', () => ({
  withErrorHandler: (handler: any) => handler,
}));

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

jest.mock('@/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { traineeStatusService } from '@/services/traineeStatusService';
import { requireTenantContext } from '@/middleware/tenantContext';
import { supabaseAdmin } from '@/lib/supabase-admin';

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440001';
const USER_ID = '550e8400-e29b-41d4-a716-446655440002';
const TRAINEE_ID = '550e8400-e29b-41d4-a716-446655440010';
const OTHER_TRAINEE_ID = '550e8400-e29b-41d4-a716-446655440011';
const ENROLLMENT_ID = '550e8400-e29b-41d4-a716-446655440020';

function mockChain(result: { data: any; error: any }) {
  const chain: any = {
    select: jest.fn().mockImplementation(() => chain),
    eq: jest.fn().mockImplementation(() => chain),
    maybeSingle: jest.fn().mockResolvedValue(result),
  };
  return chain;
}

describe('GET & OPTIONS /api/trainee-status/enrollment/[enrollmentId]', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('CORS OPTIONS preflight', () => {
    it('returns 200 with CORS headers for an allowed origin on enrollment status route', async () => {
      const req = new NextRequest(
        `http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`,
        { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } }
      );
      const res = await OPTIONS(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    });

    it('returns 403 for a disallowed origin on enrollment status route', async () => {
      const req = new NextRequest(
        `http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`,
        { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } }
      );
      const res = await OPTIONS(req);
      expect(res.status).toBe(403);
    });

    it('returns 200 with CORS headers for an allowed origin on /api/trainee-status', async () => {
      const req = new NextRequest('http://localhost:3003/api/trainee-status', {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173' },
      });
      const res = await COLLECTION_OPTIONS(req);
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    });
  });

  describe('GET validation & authorization', () => {
    it('returns 400 when enrollmentId is not a valid UUID', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'trainee', isSuperAdmin: false },
      });

      const req = new NextRequest('http://localhost:3003/api/trainee-status/enrollment/not-a-uuid');
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: 'not-a-uuid' }) });
      expect(res.status).toBe(400);
    });

    it('returns 404 when enrollment does not exist in tenant', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'trainee', isSuperAdmin: false },
      });
      (supabaseAdmin.from as jest.Mock).mockReturnValue(mockChain({ data: null, error: null }));

      const req = new NextRequest(`http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`);
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: ENROLLMENT_ID }) });
      expect(res.status).toBe(404);
    });

    it('returns 403 when a trainee requests another trainee enrollment (IDOR guard)', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'trainee', isSuperAdmin: false },
      });
      (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
        if (table === 'enrollments') {
          return mockChain({
            data: { id: ENROLLMENT_ID, trainee_id: OTHER_TRAINEE_ID, tenant_id: TENANT_ID },
            error: null,
          });
        }
        if (table === 'trainee_accounts') {
          return mockChain({ data: { trainee_id: TRAINEE_ID }, error: null });
        }
        return mockChain({ data: null, error: null });
      });

      const req = new NextRequest(`http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`);
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: ENROLLMENT_ID }) });
      expect(res.status).toBe(403);
      expect(traineeStatusService.getTraineeStatusByEnrollment).not.toHaveBeenCalled();
    });

    it('returns 200 { success: true, data: null } for owning trainee with no recorded status yet', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'trainee', isSuperAdmin: false },
      });
      (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
        if (table === 'enrollments') {
          return mockChain({
            data: { id: ENROLLMENT_ID, trainee_id: TRAINEE_ID, tenant_id: TENANT_ID },
            error: null,
          });
        }
        if (table === 'trainee_accounts') {
          return mockChain({ data: { trainee_id: TRAINEE_ID }, error: null });
        }
        return mockChain({ data: null, error: null });
      });
      (traineeStatusService.getTraineeStatusByEnrollment as jest.Mock).mockResolvedValue(null);

      const req = new NextRequest(`http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`);
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: ENROLLMENT_ID }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data).toBeNull();
      expect(traineeStatusService.getTraineeStatusByEnrollment).toHaveBeenCalledWith(
        ENROLLMENT_ID,
        TENANT_ID
      );
    });

    it('resolves trainee ownership via trainees.user_id fallback when trainee_accounts row is absent', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'trainee', isSuperAdmin: false },
      });
      (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
        if (table === 'enrollments') {
          return mockChain({
            data: { id: ENROLLMENT_ID, trainee_id: TRAINEE_ID, tenant_id: TENANT_ID },
            error: null,
          });
        }
        if (table === 'trainee_accounts') {
          return mockChain({ data: null, error: null });
        }
        if (table === 'trainees') {
          return mockChain({ data: { id: TRAINEE_ID }, error: null });
        }
        return mockChain({ data: null, error: null });
      });
      const mockRecord = {
        id: 'status-1',
        enrollment_id: ENROLLMENT_ID,
        graduation_status: 'graduated',
        employment_status: 'employed',
      };
      (traineeStatusService.getTraineeStatusByEnrollment as jest.Mock).mockResolvedValue(mockRecord);

      const req = new NextRequest(`http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`);
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: ENROLLMENT_ID }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data).toEqual(mockRecord);
    });

    it('allows local_admin to fetch status for any enrollment in their tenant', async () => {
      (requireTenantContext as jest.Mock).mockReturnValue({
        context: { tenantId: TENANT_ID, userId: USER_ID, role: 'local_admin', isSuperAdmin: false },
      });
      (supabaseAdmin.from as jest.Mock).mockReturnValue(
        mockChain({
          data: { id: ENROLLMENT_ID, trainee_id: OTHER_TRAINEE_ID, tenant_id: TENANT_ID },
          error: null,
        })
      );
      const mockRecord = {
        id: 'status-2',
        enrollment_id: ENROLLMENT_ID,
        graduation_status: 'graduated',
        employment_status: 'self_employed',
      };
      (traineeStatusService.getTraineeStatusByEnrollment as jest.Mock).mockResolvedValue(mockRecord);

      const req = new NextRequest(`http://localhost:3003/api/trainee-status/enrollment/${ENROLLMENT_ID}`);
      const res = await GET(req, { params: Promise.resolve({ enrollmentId: ENROLLMENT_ID }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data).toEqual(mockRecord);
    });
  });
});
