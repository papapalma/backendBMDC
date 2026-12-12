import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const mockInsertSingle = jest.fn<(...args: any[]) => Promise<any>>();
const mockVerifySingle = jest.fn<(...args: any[]) => Promise<any>>();
const mockEmailVerifMaybeSingle = jest.fn<(...args: any[]) => Promise<any>>();
const mockEmailVerifEq = jest.fn<(...args: any[]) => any>();
const mockUpdateEq = jest.fn<(...args: any[]) => Promise<any>>();
const mockSendEmail = jest.fn<(...args: any[]) => Promise<any>>();
const mockSendWhatsApp = jest.fn<(...args: any[]) => Promise<any>>();

const mockTraineeSelect = jest.fn<(...args: any[]) => any>();
const mockTraineeIlike = jest.fn<(...args: any[]) => any>();
const mockTraineeIs = jest.fn<(...args: any[]) => any>();
const mockTraineeEq = jest.fn<(...args: any[]) => any>();
const mockTraineeLimit = jest.fn<(...args: any[]) => any>();
const mockTraineeMaybeSingle = jest.fn<(...args: any[]) => Promise<any>>();

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn((table: string) => {
      if (table === 'email_verifications') {
        const selectChain: any = {
          eq: jest.fn((...args: any[]) => {
            mockEmailVerifEq(...args);
            return selectChain;
          }),
          order: jest.fn(() => selectChain),
          limit: jest.fn(() => selectChain),
          single: mockVerifySingle,
          maybeSingle: mockEmailVerifMaybeSingle,
        };

        return {
          insert: jest.fn(() => ({
            select: jest.fn(() => ({
              single: mockInsertSingle,
            })),
          })),
          select: jest.fn(() => selectChain),
          update: jest.fn(() => ({
            eq: mockUpdateEq,
          })),
        };
      }

      if (table === 'trainees') {
        const traineeChain: any = {
          select: jest.fn((...args: any[]) => {
            mockTraineeSelect(...args);
            return traineeChain;
          }),
          ilike: jest.fn((...args: any[]) => {
            mockTraineeIlike(...args);
            return traineeChain;
          }),
          is: jest.fn((...args: any[]) => {
            mockTraineeIs(...args);
            return traineeChain;
          }),
          eq: jest.fn((...args: any[]) => {
            mockTraineeEq(...args);
            return traineeChain;
          }),
          limit: jest.fn((...args: any[]) => {
            mockTraineeLimit(...args);
            return traineeChain;
          }),
          maybeSingle: mockTraineeMaybeSingle,
          single: mockTraineeMaybeSingle,
        };
        return traineeChain;
      }

      return {};
    }),
  },
}));

jest.mock('@/services/emailService', () => ({
  sendEmail: (...args: any[]) => mockSendEmail(...args),
}));

jest.mock('@/services/whatsappService', () => ({
  sendWhatsApp: (...args: any[]) => mockSendWhatsApp(...args),
}));

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { VerificationService } from '@/services/verificationService';

describe('VerificationService', () => {
  let service: VerificationService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new VerificationService();
    mockInsertSingle.mockResolvedValue({
      data: { id: 'verif-1', email: 'trainee@gmail.com', code: '123456' },
      error: null,
    });
    mockUpdateEq.mockResolvedValue({ error: null });
    mockTraineeMaybeSingle.mockResolvedValue({ data: null, error: null });
    mockEmailVerifMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  it('throws when sendEmail returns { success: false } instead of reporting silent success', async () => {
    mockSendEmail.mockResolvedValue({
      success: false,
      error: 'SMTP authentication failed',
      deliveryStatus: 'failed',
      attempts: 3,
      usedFallbackConfig: true,
    });

    await expect(
      service.sendVerificationCode({
        email: '  Trainee@Gmail.com  ',
        method: 'email',
        firstName: 'Juan',
        registrationContext: true,
        tenantId: 'tenant-123',
      })
    ).rejects.toThrow('SMTP authentication failed');

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-123',
        recipientEmail: 'trainee@gmail.com',
        templateName: 'email_verification',
      })
    );
  });

  it('succeeds and forwards tenantId when sendEmail returns { success: true }', async () => {
    mockSendEmail.mockResolvedValue({
      success: true,
      messageId: 'msg-1',
      deliveryStatus: 'sent',
      attempts: 1,
      usedFallbackConfig: false,
    });

    const result = await service.sendVerificationCode({
      email: 'Trainee@Gmail.com',
      method: 'email',
      firstName: 'Maria',
      registrationContext: true,
      tenantId: 'tenant-abc',
    });

    expect(result.success).toBe(true);
    expect(result.message).toContain('email');
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-abc',
        recipientEmail: 'trainee@gmail.com',
      })
    );
  });

  it('verifies a valid unexpired OTP with trimmed case-insensitive email', async () => {
    const future = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    mockVerifySingle.mockResolvedValue({
      data: {
        id: 'verif-1',
        email: 'trainee@gmail.com',
        code: '654321',
        expires_at: future,
        attempt_count: 0,
      },
      error: null,
    });

    const result = await service.verifyCode({
      email: '  Trainee@Gmail.com ',
      code: '654321',
    });

    expect(result.success).toBe(true);
    expect(mockUpdateEq).toHaveBeenCalledWith('id', 'verif-1');
  });

  describe('isEmailVerified', () => {
    it('returns true when an active trainee has is_verified = true even with no email_verifications row', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: { is_verified: true },
        error: null,
      });

      const verified = await service.isEmailVerified('  AdminAdded.Trainee@Example.COM  ');

      expect(verified).toBe(true);
      expect(mockTraineeIlike).toHaveBeenCalledWith('email', 'adminadded.trainee@example.com');
      expect(mockTraineeIs).toHaveBeenCalledWith('deleted_at', null);
      expect(mockTraineeEq).toHaveBeenCalledWith('is_verified', true);
      expect(mockTraineeLimit).toHaveBeenCalledWith(1);
      expect(mockEmailVerifMaybeSingle).not.toHaveBeenCalled();
    });

    it('falls back to email_verifications.verified_at via maybeSingle() when no active verified trainee exists', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({ data: null, error: null });
      mockEmailVerifMaybeSingle.mockResolvedValue({
        data: { verified_at: '2026-12-01T10:00:00.000Z' },
        error: null,
      });

      const verified = await service.isEmailVerified('  Self.Reg@Example.COM ');

      expect(verified).toBe(true);
      expect(mockEmailVerifEq).toHaveBeenCalledWith('email', 'self.reg@example.com');
      expect(mockEmailVerifMaybeSingle).toHaveBeenCalledTimes(1);
    });

    it('returns false when neither verified trainee nor verified email_verifications row exists', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({ data: null, error: null });
      mockEmailVerifMaybeSingle.mockResolvedValue({
        data: { verified_at: null },
        error: null,
      });

      expect(await service.isEmailVerified('pending@example.com')).toBe(false);

      mockEmailVerifMaybeSingle.mockResolvedValue({ data: null, error: null });
      expect(await service.isEmailVerified('unknown@example.com')).toBe(false);
    });

    it('falls back to email_verifications when trainee lookup returns an error', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: null,
        error: { message: 'transient error' },
      });
      mockEmailVerifMaybeSingle.mockResolvedValue({
        data: { verified_at: '2026-12-01T12:00:00.000Z' },
        error: null,
      });

      await expect(service.isEmailVerified('fallback@example.com')).resolves.toBe(true);
    });

    it('returns false for empty, whitespace-only, or invalid email input without querying DB', async () => {
      expect(await service.isEmailVerified('')).toBe(false);
      expect(await service.isEmailVerified('   ')).toBe(false);
      expect(await service.isEmailVerified(null as unknown as string)).toBe(false);
      expect(mockTraineeMaybeSingle).not.toHaveBeenCalled();
      expect(mockEmailVerifMaybeSingle).not.toHaveBeenCalled();
    });
  });

  describe('resolveTraineeContext', () => {
    it('trims email, filters deleted_at IS NULL, and resolves trainee context via maybeSingle()', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: { id: 'trainee-123', is_verified: true },
        error: null,
      });

      const context = await service.resolveTraineeContext('  Juan.DelaCruz@Example.com  ');

      expect(context).toEqual({ traineeId: 'trainee-123', isVerified: true });
      expect(mockTraineeIlike).toHaveBeenCalledWith('email', 'Juan.DelaCruz@Example.com');
      expect(mockTraineeIs).toHaveBeenCalledWith('deleted_at', null);
      expect(mockTraineeLimit).toHaveBeenCalledWith(1);
    });

    it('returns null when no active trainee exists or input is blank/whitespace', async () => {
      expect(await service.resolveTraineeContext('   ')).toBeNull();
      expect(mockTraineeMaybeSingle).not.toHaveBeenCalled();

      mockTraineeMaybeSingle.mockResolvedValue({ data: null, error: null });
      expect(await service.resolveTraineeContext('missing@example.com')).toBeNull();
    });

    it('throws on non-PGRST116 database errors', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      });

      await expect(service.resolveTraineeContext('err@example.com')).rejects.toThrow(
        'Failed to resolve trainee context'
      );
    });
  });

  describe('isAlreadyAuthenticated', () => {
    it('trims email, filters deleted_at IS NULL, and returns true when trainee is verified', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: { is_verified: true },
        error: null,
      });

      const result = await service.isAlreadyAuthenticated('  Verified.User@Example.com  ');

      expect(result).toBe(true);
      expect(mockTraineeIlike).toHaveBeenCalledWith('email', 'Verified.User@Example.com');
      expect(mockTraineeIs).toHaveBeenCalledWith('deleted_at', null);
      expect(mockTraineeLimit).toHaveBeenCalledWith(1);
    });

    it('returns false when trainee is unverified, missing, or email is whitespace-only', async () => {
      expect(await service.isAlreadyAuthenticated('   ')).toBe(false);
      expect(mockTraineeMaybeSingle).not.toHaveBeenCalled();

      mockTraineeMaybeSingle.mockResolvedValue({
        data: { is_verified: false },
        error: null,
      });
      expect(await service.isAlreadyAuthenticated('unverified@example.com')).toBe(false);

      mockTraineeMaybeSingle.mockResolvedValue({ data: null, error: null });
      expect(await service.isAlreadyAuthenticated('missing@example.com')).toBe(false);
    });

    it('fails gracefully and returns false on database error', async () => {
      mockTraineeMaybeSingle.mockResolvedValue({
        data: null,
        error: { code: '500', message: 'db failure' },
      });

      await expect(service.isAlreadyAuthenticated('err@example.com')).resolves.toBe(false);
    });
  });
});
