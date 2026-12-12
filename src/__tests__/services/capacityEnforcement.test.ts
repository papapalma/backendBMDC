import { NextRequest } from 'next/server';

const mockFrom = jest.fn();
const mockDbUpdate = jest.fn();
const mockRequireTenantContext = jest.fn();

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

jest.mock('@/lib/db', () => ({
  db: {
    update: (...args: any[]) => mockDbUpdate(...args),
  },
}));

jest.mock('@/utils/fileUpload', () => ({
  deleteImageWithThumbnail: jest.fn(),
  ensureThumbnailForImagePath: jest.fn(async () => '/uploads/images/defaults/blank-thumbnail.webp'),
}));

jest.mock('@/middleware/tenantContext', () => ({
  requireTenantContext: (...args: any[]) => mockRequireTenantContext(...args),
}));

jest.mock('@/middleware/errorHandler', () => ({
  withErrorHandler: (handler: Function) => handler,
}));

jest.mock('@/services/activityLogService', () => ({
  activityLogService: { logAction: jest.fn(async () => undefined) },
}));

jest.mock('@/services/emailService', () => ({
  sendAccountApprovalConfirmationEmail: jest.fn(async () => undefined),
  sendWelcomeEmail: jest.fn(async () => undefined),
  sendRegistrationRejectionEmail: jest.fn(async () => undefined),
}));

jest.mock('@/services/enrollmentRequirementService', () => ({
  initializeEnrollmentRequirements: jest.fn(async () => []),
}));

import { ProgramService, programService } from '@/services/programService';
import { RegistrationService, ConflictError } from '@/services/registrationService';
import { TraineeService, TraineeConflictError } from '@/services/traineeService';
import { PATCH as patchEnrollment } from '@/app/api/enrollments/[id]/route';

function makeChain(result: any) {
  const chain: any = {
    select: jest.fn(() => chain),
    insert: jest.fn(() => chain),
    update: jest.fn(() => chain),
    delete: jest.fn(() => chain),
    eq: jest.fn(() => chain),
    ilike: jest.fn(() => chain),
    in: jest.fn(() => chain),
    is: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    single: jest.fn(async () => result),
    maybeSingle: jest.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe('Program Capacity Unification & Hard Enforcement', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const programId = '22222222-2222-4222-8222-222222222222';
  const traineeId = '33333333-3333-4333-8333-333333333333';
  const reviewerId = '44444444-4444-4444-8444-444444444444';

  beforeEach(() => {
    jest.clearAllMocks();
    mockFrom.mockReset();
    mockDbUpdate.mockReset();
    jest.restoreAllMocks();
  });

  describe('ProgramService confirmed counting & mirroring', () => {
    const service = new ProgramService();

    it('counts only confirmed active/enrolled trainees and excludes pending, rejected, soft-deleted, and excluded trainee', async () => {
      mockFrom.mockReturnValueOnce(
        makeChain({
          data: [
            { trainee_id: 't1', trainee: { deleted_at: null, registration_status: 'completed' } },
            { trainee_id: 't2', trainee: { deleted_at: null, registration_status: 'approved' } },
            { trainee_id: 't3', trainee: { deleted_at: null, registration_status: 'pending' } },
            { trainee_id: 't4', trainee: { deleted_at: null, registration_status: 'rejected' } },
            { trainee_id: 't5', trainee: { deleted_at: '2026-11-01T00:00:00Z', registration_status: 'completed' } },
            { trainee_id: traineeId, trainee: { deleted_at: null, registration_status: 'completed' } },
          ],
          error: null,
        })
      );

      const count = await service.getCurrentEnrollmentCount(programId, tenantId, {
        excludeTraineeId: traineeId,
      });

      expect(count).toBe(2);
    });

    it('blocks assertProgramHasCapacity when confirmed count is at or over enrollment_limit (25/24)', async () => {
      mockFrom
        .mockReturnValueOnce(
          makeChain({
            data: { id: programId, enrollment_limit: 24, max_trainees: 55 },
            error: null,
          })
        )
        .mockReturnValueOnce(
          makeChain({
            data: Array.from({ length: 25 }, (_, i) => ({
              trainee_id: `t-${i}`,
              trainee: { deleted_at: null, registration_status: 'completed' },
            })),
            error: null,
          })
        );

      const result = await service.assertProgramHasCapacity(programId, tenantId);
      expect(result.allowed).toBe(false);
      expect(result.currentEnrollment).toBe(25);
      expect(result.capacityLimit).toBe(24);
    });

    it('mirrors enrollment_limit into max_trainees on createProgram and updateProgram', async () => {
      const insertChain = makeChain({
        data: { id: programId, name: 'Welding', max_trainees: 24, enrollment_limit: 24 },
        error: null,
      });
      mockFrom.mockReturnValueOnce(insertChain);

      await service.createProgram({
        name: 'Welding',
        duration_weeks: 6,
        start_date: '2026-11-01T00:00:00Z',
        end_date: '2026-12-15T00:00:00Z',
        type_of_funding: 'TESDA',
        enrollment_limit: 24,
        max_trainees: 55,
        tenantId,
      });

      expect(insertChain.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          enrollment_limit: 24,
          max_trainees: 24,
        })
      );

      // Now verify updateProgram mirrors enrollment_limit -> max_trainees
      mockFrom.mockReturnValueOnce(
        makeChain({
          data: { id: programId, start_date: '2026-11-01', end_date: '2026-12-15', status: 'active' },
          error: null,
        })
      );
      mockDbUpdate.mockResolvedValueOnce({
        id: programId,
        enrollment_limit: 30,
        max_trainees: 30,
      });

      await service.updateProgram(programId, { enrollment_limit: 30 });
      expect(mockDbUpdate).toHaveBeenCalledWith(
        'programs',
        programId,
        expect.objectContaining({ enrollment_limit: 30, max_trainees: 30 })
      );
    });
  });

  describe('RegistrationService capacity enforcement', () => {
    const regService = new RegistrationService();

    it('blocks approveRegistration with ConflictError when program is at capacity without updating trainee', async () => {
      const fetchTraineeChain = makeChain({
        data: {
          id: traineeId,
          tenant_id: tenantId,
          email: 'applicant@example.com',
          first_name: 'Juan',
          last_name: 'Dela Cruz',
          registration_status: 'pending',
          created_at: '2026-11-10T00:00:00Z',
          enrollments: [{ program_id: programId, status: 'enrolled', created_at: '2026-11-10T00:00:00Z' }],
        },
        error: null,
      });
      mockFrom.mockReturnValueOnce(fetchTraineeChain);

      const capSpy = jest.spyOn(programService, 'assertProgramHasCapacity').mockResolvedValueOnce({
        allowed: false,
        currentEnrollment: 24,
        capacityLimit: 24,
        reason: 'Program is at capacity (24/24 trainees enrolled) and cannot accept new enrollments.',
      });

      await expect(regService.approveRegistration(traineeId, reviewerId)).rejects.toThrow(ConflictError);
      expect(capSpy).toHaveBeenCalledWith(programId, tenantId, { excludeTraineeId: traineeId });
      // Must not have called any update on trainees after fetch
      expect(mockFrom).toHaveBeenCalledTimes(1);
    });
  });

  describe('TraineeService.createTrainee capacity enforcement', () => {
    const traineeService = new TraineeService();

    it('blocks createTrainee with TraineeConflictError when target program is full before inserting user', async () => {
      mockFrom
        .mockReturnValueOnce(makeChain({ data: null, error: null })) // existing trainee check
        .mockReturnValueOnce(makeChain({ data: null, error: null })); // existing user check

      jest.spyOn(programService, 'assertProgramHasCapacity').mockResolvedValueOnce({
        allowed: false,
        currentEnrollment: 24,
        capacityLimit: 24,
        reason: 'Program is at capacity (24/24 trainees enrolled) and cannot accept new enrollments.',
      });

      await expect(
        traineeService.createTrainee({
          first_name: 'Maria',
          last_name: 'Santos',
          middle_name: 'R',
          email: 'maria@example.com',
          phone: '09171234567',
          sex: 'Female',
          birth_date: '2000-01-01',
          birth_place: 'Bongabong',
          civil_status: 'Single',
          province: 'Oriental Mindoro',
          municipality: 'Bongabong',
          barangay: 'Poblacion',
          street: 'Main St',
          educational_attainment: 'College',
          course: 'BSIT',
          year_graduated: '2022',
          classification: 'Unemployed',
          employment_status: 'Unemployed',
          program_id: programId,
          tenantId,
        })
      ).rejects.toThrow(TraineeConflictError);

      // Only the two duplicate checks ran — no user/trainee insert occurred
      expect(mockFrom).toHaveBeenCalledTimes(2);
    });
  });

  describe('PATCH /api/enrollments/[id] reactivation vs drop/complete', () => {
    const enrollmentId = '55555555-5555-4555-8555-555555555555';

    beforeEach(() => {
      mockRequireTenantContext.mockReturnValue({
        context: {
          tenantId,
          userId: reviewerId,
          role: 'local_admin',
          isSuperAdmin: false,
        },
      });
    });

    it('blocks reactivating a dropped enrollment into enrolled when program is full', async () => {
      mockFrom.mockReturnValueOnce(
        makeChain({
          data: { id: enrollmentId, tenant_id: tenantId, status: 'dropped', trainee_id: traineeId, program_id: programId },
          error: null,
        })
      );

      jest.spyOn(programService, 'assertProgramHasCapacity').mockResolvedValueOnce({
        allowed: false,
        currentEnrollment: 24,
        capacityLimit: 24,
        reason: 'Program is at capacity (24/24 trainees enrolled) and cannot accept new enrollments.',
      });

      const req = new NextRequest(`http://localhost:3003/api/enrollments/${enrollmentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'enrolled' }),
      });

      const res = await patchEnrollment(req, { params: Promise.resolve({ id: enrollmentId }) });
      expect(res.status).toBe(400);
    });

    it('allows dropping an enrolled trainee even when program is over capacity (25/24)', async () => {
      mockFrom
        .mockReturnValueOnce(
          makeChain({
            data: { id: enrollmentId, tenant_id: tenantId, status: 'enrolled', trainee_id: traineeId, program_id: programId },
            error: null,
          })
        )
        .mockReturnValueOnce(
          makeChain({
            data: {
              id: enrollmentId,
              tenant_id: tenantId,
              trainee_id: traineeId,
              program_id: programId,
              status: 'dropped',
            },
            error: null,
          })
        );

      const capSpy = jest.spyOn(programService, 'assertProgramHasCapacity');

      const req = new NextRequest(`http://localhost:3003/api/enrollments/${enrollmentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'dropped' }),
      });

      const res = await patchEnrollment(req, { params: Promise.resolve({ id: enrollmentId }) });
      expect(res.status).toBe(200);
      expect(capSpy).not.toHaveBeenCalled();
    });
  });
});
