import { NextRequest } from 'next/server';
import { GET } from '@/app/api/reports/programs/route';
import { requireTenantContext } from '@/middleware/tenantContext';
import { supabaseAdmin } from '@/lib/supabase-admin';

jest.mock('@/middleware/tenantContext');
jest.mock('@/lib/supabase-admin');
jest.mock('@/middleware/errorHandler', () => ({
  withErrorHandler: (handler: Function) => handler,
}));

function createChainableQuery(result: { data: any; error: any }, spies?: Record<string, jest.Mock>) {
  const chain: any = {
    select: jest.fn(() => chain),
    eq: jest.fn((...args: any[]) => {
      spies?.eq?.(...args);
      return chain;
    }),
    in: jest.fn((...args: any[]) => {
      spies?.in?.(...args);
      return chain;
    }),
    is: jest.fn((...args: any[]) => {
      spies?.is?.(...args);
      return chain;
    }),
    gte: jest.fn((...args: any[]) => {
      spies?.gte?.(...args);
      return chain;
    }),
    lt: jest.fn((...args: any[]) => {
      spies?.lt?.(...args);
      return chain;
    }),
    order: jest.fn(() => Promise.resolve(result)),
    range: jest.fn(() => Promise.resolve(result)),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe('GET /api/reports/programs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('chunks large trainee ID lists so 500+ enrollments do not overflow PostgREST URL limits', async () => {
    (requireTenantContext as jest.Mock).mockReturnValue({
      context: {
        tenantId: 'tenant-1',
        userId: 'staff-1',
        role: 'staff_training_coordinator',
        isSuperAdmin: false,
      },
    });

    const enrollments = Array.from({ length: 350 }, (_, idx) => ({
      program_id: 'prog-1',
      trainee_id: `trainee-${idx + 1}`,
      status: idx < 50 ? 'completed' : 'enrolled',
      enrollment_date: '2026-10-15',
    }));

    const traineeChunkSizes: number[] = [];
    const enrollmentEqSpy = jest.fn();
    const traineeIsSpy = jest.fn();

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'programs') {
        return createChainableQuery({
          data: [
            {
              id: 'prog-1',
              name: 'SMAW NC II',
              status: 'active',
              max_trainees: 400,
              enrollment_limit: 400,
              start_date: '2026-10-01',
              end_date: '2026-11-26',
              created_at: '2026-09-28T00:00:00Z',
            },
          ],
          error: null,
        });
      }

      if (table === 'enrollments') {
        return createChainableQuery(
          { data: enrollments, error: null },
          { eq: enrollmentEqSpy }
        );
      }

      if (table === 'trainees') {
        const traineeChain: any = {
          select: jest.fn(() => traineeChain),
          in: jest.fn((_col: string, ids: string[]) => {
            traineeChunkSizes.push(ids.length);
            traineeChain._ids = ids;
            return traineeChain;
          }),
          is: jest.fn((...args: any[]) => {
            traineeIsSpy(...args);
            return Promise.resolve({
              data: (traineeChain._ids as string[]).map((id) => ({
                id,
                first_name: 'Trainee',
                last_name: id,
                email: `${id}@bmdc.site`,
              })),
              error: null,
            });
          }),
        };
        return traineeChain;
      }

      throw new Error(`Unexpected table: ${table}`);
    });

    const req = { url: 'http://localhost:3003/api/reports/programs' } as NextRequest;
    const response = await GET(req);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(enrollmentEqSpy).toHaveBeenCalledWith('tenant_id', 'tenant-1');
    expect(traineeIsSpy).toHaveBeenCalledWith('deleted_at', null);
    expect(traineeChunkSizes).toEqual([150, 150, 50]);
    expect(body.data.totalPrograms).toBe(1);
    expect(body.data.programStats).toHaveLength(1);
    expect(body.data.programStats[0].enrolledCount).toBe(350);
    expect(body.data.programStats[0].completedCount).toBe(50);
    expect(body.data.programStats[0].students).toHaveLength(350);
  });

  it('filters by program_id, preserves roster enrollments across date ranges, and excludes soft-deleted trainees', async () => {
    (requireTenantContext as jest.Mock).mockReturnValue({
      context: {
        tenantId: 'tenant-1',
        userId: 'admin-1',
        role: 'local_admin',
        isSuperAdmin: false,
      },
    });

    const programEqSpy = jest.fn();
    const enrollmentEqSpy = jest.fn();
    const enrollmentGteSpy = jest.fn();
    const enrollmentLtSpy = jest.fn();

    (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
      if (table === 'programs') {
        return createChainableQuery(
          {
            data: [
              {
                id: 'prog-2',
                name: 'Driving NC II',
                status: 'active',
                max_trainees: 10,
                enrollment_limit: 10,
                start_date: '2026-10-01',
                end_date: '2026-12-01',
                created_at: '2026-09-20T00:00:00Z',
              },
            ],
            error: null,
          },
          { eq: programEqSpy }
        );
      }

      if (table === 'enrollments') {
        return createChainableQuery(
          {
            data: [
              {
                program_id: 'prog-2',
                trainee_id: 't-active',
                status: 'completed',
                enrollment_date: '2026-10-10T00:00:00Z',
              },
              {
                program_id: 'prog-2',
                trainee_id: 't-deleted',
                status: 'enrolled',
                enrollment_date: '2026-10-12T00:00:00Z',
              },
            ],
            error: null,
          },
          { eq: enrollmentEqSpy, gte: enrollmentGteSpy, lt: enrollmentLtSpy }
        );
      }

      if (table === 'trainees') {
        // Simulate `.is('deleted_at', null)` returning only non-deleted trainee
        return createChainableQuery({
          data: [
            {
              id: 't-active',
              first_name: 'Maria',
              last_name: 'Clara',
              email: 'maria@example.com',
            },
          ],
          error: null,
        });
      }

      throw new Error(`Unexpected table: ${table}`);
    });

    const req = {
      url: 'http://localhost:3003/api/reports/programs?program_id=prog-2&startDate=2026-10-01&endDate=2026-10-31',
    } as NextRequest;
    const response = await GET(req);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(programEqSpy).toHaveBeenCalledWith('id', 'prog-2');
    expect(enrollmentEqSpy).toHaveBeenCalledWith('tenant_id', 'tenant-1');
    expect(enrollmentGteSpy).not.toHaveBeenCalled();
    expect(enrollmentLtSpy).not.toHaveBeenCalled();
    expect(body.data.enrollmentRate).toBe(10); // 1 non-deleted / 10 capacity
    expect(body.data.programStats[0].enrolledCount).toBe(1);
    expect(body.data.programStats[0].completedCount).toBe(1);
    expect(body.data.programStats[0].students).toEqual(['Maria Clara']);
  });

  it('denies trainee role with 403', async () => {
    (requireTenantContext as jest.Mock).mockReturnValue({
      context: {
        tenantId: 'tenant-1',
        userId: 'trainee-1',
        role: 'trainee',
        isSuperAdmin: false,
      },
    });

    const req = { url: 'http://localhost:3003/api/reports/programs' } as NextRequest;
    const response = await GET(req);
    expect(response.status).toBe(403);
  });
});
