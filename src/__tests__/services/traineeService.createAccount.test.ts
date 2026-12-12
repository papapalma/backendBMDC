import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';

type TableName =
  | 'users'
  | 'trainees'
  | 'trainee_accounts'
  | 'users_tenants'
  | 'tenants'
  | 'email_verifications'
  | 'enrollments'
  | 'refresh_tokens'
  | 'account_lockouts';

interface InMemoryDb {
  users: Array<Record<string, any>>;
  trainees: Array<Record<string, any>>;
  trainee_accounts: Array<Record<string, any>>;
  users_tenants: Array<Record<string, any>>;
  tenants: Array<Record<string, any>>;
  email_verifications: Array<Record<string, any>>;
  enrollments: Array<Record<string, any>>;
  refresh_tokens: Array<Record<string, any>>;
  account_lockouts: Array<Record<string, any>>;
}

interface FaultInjection {
  failOnInsert: Partial<Record<TableName, { message: string; code?: string }>>;
  failOnUpdate: Partial<Record<TableName, { message: string; code?: string }>>;
}

const TENANT_A_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_B_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAFF_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function createInitialDb(): InMemoryDb {
  return {
    users: [
      {
        id: ADMIN_USER_ID,
        email: 'admin@tenant-a.test',
        username: 'admin_a',
        password_hash: 'unused',
        role: 'local_admin',
        preferred_language: 'en',
        deleted_at: null,
      },
      {
        id: STAFF_USER_ID,
        email: 'coordinator@tenant-a.test',
        username: 'coord_a',
        password_hash: 'unused',
        role: 'staff_training_coordinator',
        preferred_language: 'en',
        deleted_at: null,
      },
      {
        id: OTHER_USER_ID,
        email: 'trainee.user@tenant-a.test',
        username: 'trainee_u',
        password_hash: 'unused',
        role: 'trainee',
        preferred_language: 'en',
        deleted_at: null,
      },
    ],
    trainees: [],
    trainee_accounts: [],
    users_tenants: [
      { user_id: ADMIN_USER_ID, tenant_id: TENANT_A_ID, is_primary: true },
      { user_id: STAFF_USER_ID, tenant_id: TENANT_A_ID, is_primary: true },
    ],
    tenants: [
      { id: TENANT_A_ID, name: 'BMDC Test Tenant A', status: 'active' },
      { id: TENANT_B_ID, name: 'BMDC Test Tenant B', status: 'active' },
    ],
    email_verifications: [],
    enrollments: [],
    refresh_tokens: [],
    account_lockouts: [],
  };
}

let mockDb: InMemoryDb = createInitialDb();
let operationLog: string[] = [];
let faults: FaultInjection = { failOnInsert: {}, failOnUpdate: {} };

function cloneRow<T>(row: T): T {
  return JSON.parse(JSON.stringify(row));
}

function ilikeMatch(actual: unknown, pattern: string): boolean {
  if (typeof actual !== 'string') return false;
  if (!pattern.includes('%') && !pattern.includes('_')) {
    return actual.toLowerCase() === pattern.toLowerCase();
  }
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regexStr = `^${escaped.replace(/%/g, '.*').replace(/_/g, '.')}$`;
  return new RegExp(regexStr, 'i').test(actual);
}

function makeQueryBuilder(table: TableName) {
  let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  let selectColumns = '*';
  let payload: any = null;
  let upsertOptions: { onConflict?: string } | undefined;
  const predicates: Array<(row: Record<string, any>) => boolean> = [];
  let orderBy: { col: string; ascending: boolean } | null = null;
  let limitCount: number | null = null;
  let singleMode: 'none' | 'single' | 'maybeSingle' = 'none';

  const applyJoin = (row: Record<string, any>): Record<string, any> => {
    const copy = cloneRow(row);
    if (table === 'trainees' && selectColumns.includes('trainee_accounts')) {
      const links = mockDb.trainee_accounts
        .filter((ta) => ta.trainee_id === row.id)
        .map((ta) => {
          const linkedUser = mockDb.users.find((u) => u.id === ta.user_id) || null;
          return {
            ...cloneRow(ta),
            users: linkedUser ? { email: linkedUser.email } : null,
          };
        });
      copy.trainee_accounts = links;
    }
    if (table === 'trainees' && selectColumns.includes('enrollments')) {
      copy.enrollments = mockDb.enrollments
        .filter((e) => e.trainee_id === row.id)
        .map(cloneRow);
    }
    if (table === 'users_tenants' && selectColumns.includes('tenants')) {
      const tenant = mockDb.tenants.find((t) => t.id === row.tenant_id) || null;
      copy.tenants = tenant ? cloneRow(tenant) : null;
    }
    if (table === 'trainee_accounts' && selectColumns.includes('trainees')) {
      const trainee = mockDb.trainees.find((t) => t.id === row.trainee_id) || null;
      copy.trainees = trainee ? cloneRow(trainee) : null;
    }
    return copy;
  };

  const execute = (): { data: any; error: any } => {
    const rows = mockDb[table] as Array<Record<string, any>>;

    if (op === 'insert') {
      operationLog.push(`insert:${table}`);
      const injected = faults.failOnInsert[table];
      if (injected) {
        return { data: null, error: injected };
      }

      let items: Array<Record<string, any>>;
      try {
        items = (Array.isArray(payload) ? payload : [payload]).map((item) => {
          const record: Record<string, any> = { ...cloneRow(item) };
          if (
            !record.id &&
            table !== 'users_tenants' &&
            table !== 'account_lockouts'
          ) {
            record.id = crypto.randomUUID();
          }
          if (table === 'users') {
            if (record.deleted_at === undefined) record.deleted_at = null;
            if (record.preferred_language === undefined) record.preferred_language = 'en';
          }
          if (table === 'trainees') {
            if (record.deleted_at === undefined) record.deleted_at = null;
            if (record.is_verified === undefined) record.is_verified = false;
            if (record.created_at === undefined) record.created_at = new Date().toISOString();
          }
          if (table === 'trainee_accounts') {
            if (rows.some((r) => r.trainee_id === record.trainee_id)) {
              throw { code: '23505', message: 'duplicate key value violates unique constraint "trainee_accounts_trainee_id_key"' };
            }
            if (rows.some((r) => r.user_id === record.user_id)) {
              throw { code: '23505', message: 'duplicate key value violates unique constraint "trainee_accounts_user_id_key"' };
            }
          }
          if (table === 'users_tenants') {
            if (rows.some((r) => r.user_id === record.user_id && r.tenant_id === record.tenant_id)) {
              throw { code: '23505', message: 'duplicate key value violates unique constraint "users_tenants_pkey"' };
            }
          }
          return record;
        });

        rows.push(...items);
      } catch (constraintErr: any) {
        return { data: null, error: constraintErr };
      }

      const projected = items.map(applyJoin);
      if (singleMode === 'single' || singleMode === 'maybeSingle') {
        return { data: projected[0] ?? null, error: null };
      }
      return { data: projected, error: null };
    }

    if (op === 'upsert') {
      operationLog.push(`upsert:${table}`);
      const injected = faults.failOnInsert[table];
      if (injected) {
        return { data: null, error: injected };
      }

      const items = Array.isArray(payload) ? payload : [payload];
      const conflictCols = (upsertOptions?.onConflict || 'id')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);

      const affected: Array<Record<string, any>> = [];
      for (const raw of items) {
        const item = cloneRow(raw);
        const existingIdx = rows.findIndex((r) =>
          conflictCols.every((c) => r[c] === item[c])
        );

        if (table === 'trainee_accounts') {
          const conflictingUser = rows.find(
            (r, idx) => idx !== existingIdx && r.user_id === item.user_id
          );
          if (conflictingUser) {
            return {
              data: null,
              error: {
                code: '23505',
                message: 'duplicate key value violates unique constraint "trainee_accounts_user_id_key"',
              },
            };
          }
        }

        if (existingIdx >= 0) {
          rows[existingIdx] = { ...rows[existingIdx], ...item };
          affected.push(rows[existingIdx]);
        } else {
          if (!item.id && table !== 'users_tenants' && table !== 'account_lockouts') {
            item.id = crypto.randomUUID();
          }
          rows.push(item);
          affected.push(item);
        }
      }

      const projected = affected.map(applyJoin);
      if (singleMode === 'single' || singleMode === 'maybeSingle') {
        return { data: projected[0] ?? null, error: null };
      }
      return { data: projected, error: null };
    }

    if (op === 'update') {
      operationLog.push(`update:${table}`);
      const injected = faults.failOnUpdate[table];
      if (injected) {
        return { data: null, error: injected };
      }

      const matched: Array<Record<string, any>> = [];
      for (let i = 0; i < rows.length; i++) {
        if (predicates.every((p) => p(rows[i]))) {
          rows[i] = { ...rows[i], ...cloneRow(payload) };
          matched.push(rows[i]);
        }
      }

      const projected = matched.map(applyJoin);
      if (singleMode === 'single') {
        if (projected.length === 0) {
          return { data: null, error: { code: 'PGRST116', message: 'No rows found' } };
        }
        return { data: projected[0], error: null };
      }
      if (singleMode === 'maybeSingle') {
        return { data: projected[0] ?? null, error: null };
      }
      return { data: projected, error: null };
    }

    if (op === 'delete') {
      operationLog.push(`delete:${table}`);
      const deleted: Array<Record<string, any>> = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        if (predicates.every((p) => p(rows[i]))) {
          deleted.push(rows[i]);
          rows.splice(i, 1);
        }
      }
      return { data: deleted.map(cloneRow), error: null };
    }

    // select
    let result = rows.filter((row) => predicates.every((p) => p(row)));
    if (orderBy) {
      const { col, ascending } = orderBy;
      result = [...result].sort((a, b) => {
        const av = a[col] ?? '';
        const bv = b[col] ?? '';
        if (av < bv) return ascending ? -1 : 1;
        if (av > bv) return ascending ? 1 : -1;
        return 0;
      });
    }
    if (limitCount !== null) {
      result = result.slice(0, limitCount);
    }

    const projected = result.map(applyJoin);
    if (singleMode === 'single') {
      if (projected.length !== 1) {
        return {
          data: null,
          error: {
            code: 'PGRST116',
            message:
              projected.length === 0
                ? 'JSON object requested, multiple (or no) rows returned'
                : 'Multiple rows returned for single()',
          },
        };
      }
      return { data: projected[0], error: null };
    }
    if (singleMode === 'maybeSingle') {
      if (projected.length > 1) {
        return {
          data: null,
          error: {
            code: 'PGRST116',
            message: 'JSON object requested, multiple rows returned',
          },
        };
      }
      return { data: projected[0] ?? null, error: null };
    }

    return { data: projected, error: null };
  };

  const builder: any = {
    select: (cols: string = '*') => {
      selectColumns = cols;
      return builder;
    },
    insert: (data: any) => {
      op = 'insert';
      payload = data;
      return builder;
    },
    update: (data: any) => {
      op = 'update';
      payload = data;
      return builder;
    },
    upsert: (data: any, opts?: { onConflict?: string }) => {
      op = 'upsert';
      payload = data;
      upsertOptions = opts;
      return builder;
    },
    delete: () => {
      op = 'delete';
      return builder;
    },
    eq: (col: string, val: any) => {
      predicates.push((row) => row[col] === val);
      return builder;
    },
    neq: (col: string, val: any) => {
      predicates.push((row) => row[col] !== val);
      return builder;
    },
    ilike: (col: string, val: string) => {
      predicates.push((row) => ilikeMatch(row[col], val));
      return builder;
    },
    is: (col: string, val: any) => {
      predicates.push((row) => (val === null ? row[col] == null : row[col] === val));
      return builder;
    },
    in: (col: string, vals: any[]) => {
      predicates.push((row) => vals.includes(row[col]));
      return builder;
    },
    or: (expr: string) => {
      const clauses = expr.split(',').map((s) => s.trim());
      predicates.push((row) =>
        clauses.some((clause) => {
          const [col, operator, ...rest] = clause.split('.');
          const val = rest.join('.');
          if (operator === 'eq') return String(row[col] ?? '') === val;
          if (operator === 'ilike') return ilikeMatch(row[col], val);
          return false;
        })
      );
      return builder;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderBy = { col, ascending: opts?.ascending ?? true };
      return builder;
    },
    limit: (n: number) => {
      limitCount = n;
      return builder;
    },
    single: () => {
      singleMode = 'single';
      return Promise.resolve(execute());
    },
    maybeSingle: () => {
      singleMode = 'maybeSingle';
      return Promise.resolve(execute());
    },
    then: (onFulfilled: any, onRejected: any) =>
      Promise.resolve(execute()).then(onFulfilled, onRejected),
  };

  return builder;
}

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn((table: TableName) => makeQueryBuilder(table)),
  },
}));

jest.mock('@/utils/fileUpload', () => ({
  deleteImageWithThumbnail: jest.fn(async () => undefined),
  ensureThumbnailForImagePath: jest.fn(async () => '/uploads/images/defaults/blank-thumbnail.webp'),
}));

jest.mock('@/services/activityLogService', () => ({
  activityLogService: {
    logAction: jest.fn(async () => undefined),
  },
}));

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  TraineeService,
  TraineeConflictError,
  DEFAULT_TRAINEE_PASSWORD,
} from '@/services/traineeService';
import { VerificationService } from '@/services/verificationService';
import { POST as createTraineePOST } from '@/app/api/trainees/route';
import { POST as loginPOST } from '@/app/api/auth/login/route';
import { generateTenantScopedToken } from '@/services/multiTenantAuthService';
import { verifyToken } from '@/lib/auth/jwt';
import { resetUserSoftDeleteCache } from '@/lib/userSoftDelete';
import type { CreateTraineeInput } from '@/utils/validators';

function validTraineePayload(overrides: Partial<CreateTraineeInput> = {}): CreateTraineeInput {
  return {
    first_name: 'Juan',
    last_name: 'Dela Cruz',
    middle_name: 'Santos',
    email: 'juan.delacruz@example.com',
    phone: '09171234567',
    sex: 'Male',
    birth_date: '2000-01-15',
    birth_place: 'Manila',
    civil_status: 'Single',
    province: 'Metro Manila',
    municipality: 'Manila',
    barangay: 'Barangay 1',
    street: '123 Rizal St',
    educational_attainment: 'High School',
    course: 'Computer Systems Servicing',
    year_graduated: '2020',
    classification: 'Out-of-School Youth',
    employment_status: 'Unemployed',
    ...overrides,
  };
}

function createJsonPostRequest(url: string, body: unknown, token?: string): NextRequest {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (token) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return {
    url,
    method: 'POST',
    headers,
    json: async () => body,
  } as unknown as NextRequest;
}

describe('Admin-added Trainee Pre-Confirmed Account Provisioning', () => {
  let service: TraineeService;
  let verificationService: VerificationService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockDb = createInitialDb();
    operationLog = [];
    faults = { failOnInsert: {}, failOnUpdate: {} };
    resetUserSoftDeleteCache();
    service = new TraineeService();
    verificationService = new VerificationService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('TraineeService.createTrainee', () => {
    it('exports DEFAULT_TRAINEE_PASSWORD = "Admin123" and provisions users, trainees, trainee_accounts, and users_tenants', async () => {
      expect(DEFAULT_TRAINEE_PASSWORD).toBe('Admin123');

      const result = await service.createTrainee({
        ...validTraineePayload({ email: '  Juan.DelaCruz@Example.COM  ' }),
        tenantId: TENANT_A_ID,
      });

      expect(result.default_password).toBe('Admin123');
      expect(result.temp_password).toBe('Admin123');
      const traineeRecord = result.trainee as any;
      expect(traineeRecord.email).toBe('juan.delacruz@example.com');
      expect(traineeRecord.is_verified).toBe(true);
      expect(traineeRecord.status).toBe('active');
      expect(traineeRecord.registration_status).toBe('completed');
      expect(traineeRecord.tenant_id).toBe(TENANT_A_ID);
      expect(traineeRecord.user_id).toBeTruthy();

      const createdUser = mockDb.users.find((u) => u.id === traineeRecord.user_id);
      expect(createdUser).toBeDefined();
      expect(createdUser?.email).toBe('juan.delacruz@example.com');
      expect(createdUser?.role).toBe('trainee');
      expect(createdUser?.username).toMatch(/^juandelacruz/);
      await expect(bcrypt.compare('Admin123', createdUser!.password_hash)).resolves.toBe(true);

      const accountLink = mockDb.trainee_accounts.find(
        (ta) => ta.trainee_id === result.trainee.id && ta.user_id === createdUser!.id
      );
      expect(accountLink).toBeDefined();
      expect(accountLink?.tenant_id).toBe(TENANT_A_ID);

      const userTenant = mockDb.users_tenants.find(
        (ut) => ut.user_id === createdUser!.id && ut.tenant_id === TENANT_A_ID
      );
      expect(userTenant).toBeDefined();
      expect(userTenant?.is_primary).toBe(true);
    });

    it('retries generateUniqueUsername on active username collision and falls back after 5 collisions', async () => {
      // Force Math.random() to produce deterministic 4-digit suffix 1000 on first call, 2000 on second
      const randomSpy = jest
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0) // -> juandelacruz1000 (collides)
        .mockReturnValueOnce(1000 / 9000); // -> juandelacruz2000 (free)

      mockDb.users.push({
        id: 'existing-u1',
        email: 'taken1@example.com',
        username: 'juandelacruz1000',
        password_hash: 'h',
        role: 'trainee',
        deleted_at: null,
      });

      const first = await service.createTrainee({
        ...validTraineePayload({ email: 'retry.user@example.com' }),
        tenantId: TENANT_A_ID,
      });

      const firstUser = mockDb.users.find((u) => u.id === (first.trainee as any).user_id);
      expect(firstUser?.username).toBe('juandelacruz2000');
      randomSpy.mockRestore();

      // Now force 5 consecutive collisions -> timestamp + hex fallback
      const alwaysCollide = jest.spyOn(Math, 'random').mockReturnValue(0.5); // -> mariacruz5500
      mockDb.users.push({
        id: 'existing-u2',
        email: 'taken2@example.com',
        username: 'mariacruz5500',
        password_hash: 'h',
        role: 'trainee',
        deleted_at: null,
      });

      const second = await service.createTrainee({
        ...validTraineePayload({
          first_name: 'Maria',
          last_name: 'Cruz',
          email: 'fallback.user@example.com',
        }),
        tenantId: TENANT_A_ID,
      });

      const secondUser = mockDb.users.find((u) => u.id === (second.trainee as any).user_id);
      expect(secondUser?.username).toMatch(/^mariacruz_[0-9a-z]+$/i);
      expect(secondUser?.username).not.toBe('mariacruz5500');
      alwaysCollide.mockRestore();
    });

    it('rejects missing or blank tenantId before any DB writes', async () => {
      const initialUsersCount = mockDb.users.length;
      const initialTraineesCount = mockDb.trainees.length;

      await expect(
        service.createTrainee({
          ...validTraineePayload(),
          tenantId: undefined,
        })
      ).rejects.toThrow(/tenant id is required/i);

      await expect(
        service.createTrainee({
          ...validTraineePayload(),
          tenantId: '   ',
        })
      ).rejects.toThrow(/tenant id is required/i);

      expect(mockDb.users).toHaveLength(initialUsersCount);
      expect(mockDb.trainees).toHaveLength(initialTraineesCount);
      expect(operationLog).toEqual([]);
    });

    it('throws TraineeConflictError (409) with exact messages for active trainee, archived trainee, and active user email (case-insensitive)', async () => {
      // 1. Active trainee in tenant
      mockDb.trainees.push({
        id: 't-active',
        tenant_id: TENANT_A_ID,
        email: 'active.dup@example.com',
        deleted_at: null,
      });

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: '  ACTIVE.DUP@Example.com ' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({
        name: 'TraineeConflictError',
        statusCode: 409,
        message: 'A trainee with this email already exists',
      });

      // 2. Archived trainee in tenant (deleted_at non-null)
      mockDb.trainees.push({
        id: 't-archived',
        tenant_id: TENANT_A_ID,
        email: 'archived.dup@example.com',
        deleted_at: '2026-11-01T00:00:00.000Z',
      });

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: 'ARCHIVED.DUP@Example.com' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({
        name: 'TraineeConflictError',
        statusCode: 409,
        message:
          'An archived trainee with this email already exists. Restore the trainee from Archive instead.',
      });

      // 3. Active users email across system (case-insensitive)
      mockDb.users.push({
        id: 'u-staff-existing',
        email: 'Staff.Existing@Example.com',
        username: 'staffexisting',
        password_hash: 'hash',
        role: 'local_admin',
        deleted_at: null,
      });

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: 'staff.existing@example.com' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({
        name: 'TraineeConflictError',
        statusCode: 409,
        message: 'An account with this email already exists',
      });

      // Verify instanceof TraineeConflictError holds
      try {
        await service.createTrainee({
          ...validTraineePayload({ email: 'staff.existing@example.com' }),
          tenantId: TENANT_A_ID,
        });
        throw new Error('Expected TraineeConflictError');
      } catch (err) {
        expect(err).toBeInstanceOf(TraineeConflictError);
      }
    });

    it('executes reverse compensating deletes when trainees insert fails', async () => {
      const usersBefore = mockDb.users.length;
      faults.failOnInsert.trainees = { message: 'trainees insert failed' };

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: 'fail.trainees@example.com' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({ message: 'trainees insert failed' });

      expect(mockDb.users).toHaveLength(usersBefore);
      expect(mockDb.trainees).toHaveLength(0);
      expect(mockDb.trainee_accounts).toHaveLength(0);
      expect(operationLog.filter((op) => op.startsWith('delete:'))).toEqual(['delete:users']);
    });

    it('executes reverse compensating deletes (trainees -> users) when trainee_accounts insert fails', async () => {
      const usersBefore = mockDb.users.length;
      faults.failOnInsert.trainee_accounts = { message: 'trainee_accounts insert failed' };

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: 'fail.accounts@example.com' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({ message: 'trainee_accounts insert failed' });

      expect(mockDb.users).toHaveLength(usersBefore);
      expect(mockDb.trainees).toHaveLength(0);
      expect(mockDb.trainee_accounts).toHaveLength(0);
      expect(operationLog.filter((op) => op.startsWith('delete:'))).toEqual([
        'delete:trainees',
        'delete:users',
      ]);
    });

    it('executes reverse compensating deletes (trainee_accounts -> trainees -> users) when users_tenants insert fails', async () => {
      const usersBefore = mockDb.users.length;
      const userTenantsBefore = mockDb.users_tenants.length;
      faults.failOnInsert.users_tenants = { message: 'users_tenants insert failed' };

      await expect(
        service.createTrainee({
          ...validTraineePayload({ email: 'fail.userstenants@example.com' }),
          tenantId: TENANT_A_ID,
        })
      ).rejects.toMatchObject({ message: 'users_tenants insert failed' });

      expect(mockDb.users).toHaveLength(usersBefore);
      expect(mockDb.trainees).toHaveLength(0);
      expect(mockDb.trainee_accounts).toHaveLength(0);
      expect(mockDb.users_tenants).toHaveLength(userTenantsBefore);
      expect(operationLog.filter((op) => op.startsWith('delete:'))).toEqual([
        'delete:trainee_accounts',
        'delete:trainees',
        'delete:users',
      ]);
    });
  });

  describe('TraineeService.updateTrainee & resetTraineePassword fallback paths', () => {
    it('updateTrainee provisions missing user account, links trainees.user_id, and sets is_verified = true', async () => {
      const traineeId = 'trainee-unlinked-1';
      mockDb.trainees.push({
        id: traineeId,
        tenant_id: TENANT_A_ID,
        user_id: null,
        first_name: 'Ana',
        last_name: 'Reyes',
        email: 'ana.reyes@example.com',
        status: 'active',
        registration_status: 'completed',
        is_verified: false,
        deleted_at: null,
      });

      const updated = await service.updateTrainee(traineeId, {
        first_name: 'Ana Maria',
      });

      const traineeRow = mockDb.trainees.find((t) => t.id === traineeId);
      const userRow = mockDb.users.find((u) => u.email === 'ana.reyes@example.com');
      const linkRow = mockDb.trainee_accounts.find((ta) => ta.trainee_id === traineeId);
      const tenantLink = mockDb.users_tenants.find(
        (ut) => ut.user_id === userRow?.id && ut.tenant_id === TENANT_A_ID
      );

      expect(userRow).toBeDefined();
      expect(userRow?.username).toMatch(/^anamariareyes/);
      await expect(bcrypt.compare('Admin123', userRow!.password_hash)).resolves.toBe(true);
      expect(traineeRow?.user_id).toBe(userRow!.id);
      expect(traineeRow?.is_verified).toBe(true);
      expect((updated as any).user_id).toBe(userRow!.id);
      expect((updated as any).is_verified).toBe(true);
      expect(linkRow?.user_id).toBe(userRow!.id);
      expect(tenantLink?.is_primary).toBe(true);
    });

    it('updateTrainee resolves users case-insensitively and guards trainee_accounts UNIQUE(user_id)', async () => {
      const existingTraineeA = 'trainee-tenant-a';
      const existingTraineeB = 'trainee-tenant-b';
      const sharedEmailUserId = 'user-shared-email';

      mockDb.users.push({
        id: sharedEmailUserId,
        email: 'Shared.Person@Example.COM',
        username: 'sharedperson',
        password_hash: 'h',
        role: 'trainee',
        deleted_at: null,
      });
      // Already linked to trainee-tenant-b in trainee_accounts
      mockDb.trainees.push({
        id: existingTraineeB,
        tenant_id: TENANT_B_ID,
        user_id: sharedEmailUserId,
        first_name: 'Shared',
        last_name: 'Person',
        email: 'shared.person@example.com',
        status: 'active',
        registration_status: 'completed',
        is_verified: true,
        deleted_at: null,
      });
      mockDb.trainee_accounts.push({
        id: 'ta-b',
        tenant_id: TENANT_B_ID,
        trainee_id: existingTraineeB,
        user_id: sharedEmailUserId,
      });

      // Unlinked legacy trainee in Tenant A with same email
      mockDb.trainees.push({
        id: existingTraineeA,
        tenant_id: TENANT_A_ID,
        user_id: null,
        first_name: 'Shared',
        last_name: 'Person',
        email: 'shared.person@example.com',
        status: 'active',
        registration_status: 'completed',
        is_verified: false,
        deleted_at: null,
      });

      const updated = await service.updateTrainee(existingTraineeA, {
        phone: '09181112222',
      });

      expect((updated as any).user_id).toBe(sharedEmailUserId);
      expect((updated as any).is_verified).toBe(true);
      // Should NOT overwrite or violate UNIQUE(user_id) for trainee_accounts
      expect(mockDb.trainee_accounts).toHaveLength(1);
      expect(mockDb.trainee_accounts[0].trainee_id).toBe(existingTraineeB);
    });

    it('resetTraineePassword provisions missing user account, links user_id, sets is_verified = true, and resets password to Admin123', async () => {
      const traineeId = 'trainee-reset-1';
      mockDb.trainees.push({
        id: traineeId,
        tenant_id: TENANT_A_ID,
        user_id: null,
        first_name: 'Pedro',
        last_name: 'Santos',
        email: 'pedro.santos@example.com',
        status: 'active',
        registration_status: 'completed',
        is_verified: false,
        deleted_at: null,
      });

      const res = await service.resetTraineePassword(
        { tenantId: TENANT_A_ID, userId: ADMIN_USER_ID, role: 'local_admin', isSuperAdmin: false },
        traineeId
      );

      expect(res.default_password).toBe('Admin123');
      expect(res.email).toBe('pedro.santos@example.com');

      const userRow = mockDb.users.find((u) => u.email === 'pedro.santos@example.com');
      const traineeRow = mockDb.trainees.find((t) => t.id === traineeId);
      const linkRow = mockDb.trainee_accounts.find((ta) => ta.trainee_id === traineeId);
      const tenantRow = mockDb.users_tenants.find(
        (ut) => ut.user_id === userRow?.id && ut.tenant_id === TENANT_A_ID
      );

      expect(userRow).toBeDefined();
      expect(userRow?.username).toMatch(/^pedrosantos/);
      await expect(bcrypt.compare('Admin123', userRow!.password_hash)).resolves.toBe(true);
      expect(traineeRow?.user_id).toBe(userRow!.id);
      expect(traineeRow?.is_verified).toBe(true);
      expect(linkRow?.user_id).toBe(userRow!.id);
      expect(tenantRow?.is_primary).toBe(true);
    });

    it('resetTraineePassword resolves existing user case-insensitively and preserves UNIQUE(user_id) safety on trainee_accounts', async () => {
      const traineeId = 'trainee-reset-ilike';
      const otherTraineeId = 'trainee-other-tenant';
      const existingUserId = 'user-reset-ilike';

      mockDb.users.push({
        id: existingUserId,
        email: 'Case.Match@Example.COM',
        username: 'casematch1234',
        password_hash: 'old-hash',
        role: 'trainee',
        deleted_at: null,
      });
      mockDb.trainees.push(
        {
          id: otherTraineeId,
          tenant_id: TENANT_B_ID,
          user_id: existingUserId,
          first_name: 'Case',
          last_name: 'Match',
          email: 'case.match@example.com',
          status: 'active',
          registration_status: 'completed',
          is_verified: true,
          deleted_at: null,
        },
        {
          id: traineeId,
          tenant_id: TENANT_A_ID,
          user_id: null,
          first_name: 'Case',
          last_name: 'Match',
          email: 'case.match@example.com',
          status: 'active',
          registration_status: 'completed',
          is_verified: false,
          deleted_at: null,
        }
      );
      mockDb.trainee_accounts.push({
        id: 'ta-existing',
        tenant_id: TENANT_B_ID,
        trainee_id: otherTraineeId,
        user_id: existingUserId,
      });

      await service.resetTraineePassword(
        { tenantId: TENANT_A_ID, userId: ADMIN_USER_ID, role: 'local_admin', isSuperAdmin: false },
        traineeId
      );

      const updatedUser = mockDb.users.find((u) => u.id === existingUserId);
      await expect(bcrypt.compare('Admin123', updatedUser!.password_hash)).resolves.toBe(true);
      const updatedTrainee = mockDb.trainees.find((t) => t.id === traineeId);
      expect(updatedTrainee?.user_id).toBe(existingUserId);
      expect(updatedTrainee?.is_verified).toBe(true);
      expect(mockDb.trainee_accounts).toHaveLength(1);
    });
  });

  describe('POST /api/trainees route', () => {
    it('returns 201 with default_password "Admin123" for local_admin', async () => {
      const token = generateTenantScopedToken(
        ADMIN_USER_ID,
        'admin@tenant-a.test',
        'local_admin',
        TENANT_A_ID
      );
      const req = createJsonPostRequest(
        'http://localhost:3003/api/trainees',
        validTraineePayload({ email: 'LocalAdmin.Added@Example.COM' }),
        token
      );

      const res = await createTraineePOST(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.default_password).toBe('Admin123');
      expect(body.data.temp_password).toBe('Admin123');
      expect(body.data.is_verified).toBe(true);
      expect(body.data.status).toBe('active');
      expect(body.data.registration_status).toBe('completed');
      expect(body.data.tenant_id).toBe(TENANT_A_ID);
      expect(body.data.user_id).toBeTruthy();
    });

    it('returns 201 with default_password "Admin123" for staff_training_coordinator', async () => {
      const token = generateTenantScopedToken(
        STAFF_USER_ID,
        'coordinator@tenant-a.test',
        'staff_training_coordinator',
        TENANT_A_ID
      );
      const req = createJsonPostRequest(
        'http://localhost:3003/api/trainees',
        validTraineePayload({ email: 'Coordinator.Added@Example.COM' }),
        token
      );

      const res = await createTraineePOST(req);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.default_password).toBe('Admin123');
      expect(body.data.is_verified).toBe(true);
      expect(body.data.user_id).toBeTruthy();
    });

    it('returns 409 { success: false, error } for active, archived, and active-user conflicts', async () => {
      const token = generateTenantScopedToken(
        ADMIN_USER_ID,
        'admin@tenant-a.test',
        'local_admin',
        TENANT_A_ID
      );

      // Seed active trainee, archived trainee, and active user
      mockDb.trainees.push(
        {
          id: 't-route-active',
          tenant_id: TENANT_A_ID,
          email: 'route.active@example.com',
          deleted_at: null,
        },
        {
          id: 't-route-archived',
          tenant_id: TENANT_A_ID,
          email: 'route.archived@example.com',
          deleted_at: '2026-11-10T00:00:00.000Z',
        }
      );
      mockDb.users.push({
        id: 'u-route-active',
        email: 'route.user@example.com',
        username: 'routeuser',
        password_hash: 'h',
        role: 'staff_inventory_manager',
        deleted_at: null,
      });

      const resActive = await createTraineePOST(
        createJsonPostRequest(
          'http://localhost:3003/api/trainees',
          validTraineePayload({ email: 'Route.Active@Example.COM' }),
          token
        )
      );
      expect(resActive.status).toBe(409);
      await expect(resActive.json()).resolves.toEqual({
        success: false,
        error: 'A trainee with this email already exists',
      });

      const resArchived = await createTraineePOST(
        createJsonPostRequest(
          'http://localhost:3003/api/trainees',
          validTraineePayload({ email: 'Route.Archived@Example.COM' }),
          token
        )
      );
      expect(resArchived.status).toBe(409);
      await expect(resArchived.json()).resolves.toEqual({
        success: false,
        error:
          'An archived trainee with this email already exists. Restore the trainee from Archive instead.',
      });

      const resUser = await createTraineePOST(
        createJsonPostRequest(
          'http://localhost:3003/api/trainees',
          validTraineePayload({ email: 'Route.User@Example.COM' }),
          token
        )
      );
      expect(resUser.status).toBe(409);
      await expect(resUser.json()).resolves.toEqual({
        success: false,
        error: 'An account with this email already exists',
      });
    });

    it('returns 403 for disallowed roles such as trainee', async () => {
      const token = generateTenantScopedToken(
        OTHER_USER_ID,
        'trainee.user@tenant-a.test',
        'trainee',
        TENANT_A_ID
      );
      const req = createJsonPostRequest(
        'http://localhost:3003/api/trainees',
        validTraineePayload({ email: 'unauth@example.com' }),
        token
      );

      const res = await createTraineePOST(req);
      expect(res.status).toBe(403);
    });
  });

  describe('End-to-end mocked flow: createTrainee -> verification checks -> login & pgcrypto $2a$10$ compatibility', () => {
    it('allows immediate verification status and Admin123 login after admin creates trainee', async () => {
      const adminToken = generateTenantScopedToken(
        ADMIN_USER_ID,
        'admin@tenant-a.test',
        'local_admin',
        TENANT_A_ID
      );

      const createRes = await createTraineePOST(
        createJsonPostRequest(
          'http://localhost:3003/api/trainees',
          validTraineePayload({
            first_name: 'Elena',
            last_name: 'Mendoza',
            email: 'Elena.Mendoza@Example.COM',
          }),
          adminToken
        )
      );
      expect(createRes.status).toBe(201);

      // No email_verifications OTP row exists, yet both verification checks return true
      expect(mockDb.email_verifications).toHaveLength(0);
      await expect(
        verificationService.isEmailVerified('  elena.mendoza@example.com  ')
      ).resolves.toBe(true);
      await expect(
        verificationService.isAlreadyAuthenticated('  ELENA.MENDOZA@EXAMPLE.COM ')
      ).resolves.toBe(true);

      // Immediate login with default password 'Admin123'
      const loginRes = await loginPOST(
        createJsonPostRequest('http://localhost:3003/api/auth/login', {
          email: 'Elena.Mendoza@Example.COM',
          password: 'Admin123',
        })
      );

      expect(loginRes.status).toBe(200);
      const loginBody = await loginRes.json();
      expect(loginBody.success).toBe(true);
      expect(loginBody.data.token).toEqual(expect.any(String));
      expect(loginBody.data.refreshToken).toEqual(expect.any(String));
      expect(loginBody.data.user).toMatchObject({
        email: 'elena.mendoza@example.com',
        role: 'trainee',
        tenantId: TENANT_A_ID,
        tenantName: 'BMDC Test Tenant A',
        displayName: 'Elena Mendoza',
      });

      const decoded = verifyToken(loginBody.data.token);
      expect(decoded).toMatchObject({
        email: 'elena.mendoza@example.com',
        role: 'trainee',
        tenantId: TENANT_A_ID,
      });
    });

    it('verifies bcryptjs.compare compatibility with pgcrypto $2a$10$ hashes and allows login with a $2a$10$ backfilled hash', async () => {
      // Postgres pgcrypto crypt('Admin123', gen_salt('bf', 10)) emits standard $2a$10$ Blowfish bcrypt hashes
      const pgcryptoStyleHash = '$2a$10$7EqJtq98hPqEX7fNZaFWoOePaWxn96p36WQoeG6Lruj3vjPGga31l';
      // Ensure the test fixture hash itself is a real $2a$10$ hash for 'Admin123' generated or verified by bcryptjs
      const generatedSalt = await bcrypt.genSalt(10);
      const generated2aHash = await bcrypt.hash('Admin123', generatedSalt);
      expect(generated2aHash.startsWith('$2a$10$')).toBe(true);
      await expect(bcrypt.compare('Admin123', generated2aHash)).resolves.toBe(true);
      await expect(bcrypt.compare('WrongPass', generated2aHash)).resolves.toBe(false);
      // Confirm non-matching $2a$10$ hash returns false (not crash)
      await expect(bcrypt.compare('Admin123', pgcryptoStyleHash)).resolves.toBe(false);

      // Seed a backfilled trainee record whose user has the $2a$10$ hash
      const backfilledUserId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const backfilledTraineeId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      mockDb.users.push({
        id: backfilledUserId,
        email: 'backfilled.trainee@example.com',
        username: 'backfilled_1234',
        password_hash: generated2aHash,
        role: 'trainee',
        preferred_language: 'en',
        deleted_at: null,
      });
      mockDb.trainees.push({
        id: backfilledTraineeId,
        tenant_id: TENANT_A_ID,
        user_id: backfilledUserId,
        first_name: 'Backfilled',
        last_name: 'Trainee',
        email: 'backfilled.trainee@example.com',
        status: 'active',
        registration_status: 'completed',
        is_verified: true,
        deleted_at: null,
      });
      mockDb.trainee_accounts.push({
        id: 'ta-backfilled',
        tenant_id: TENANT_A_ID,
        trainee_id: backfilledTraineeId,
        user_id: backfilledUserId,
      });
      mockDb.users_tenants.push({
        user_id: backfilledUserId,
        tenant_id: TENANT_A_ID,
        is_primary: true,
      });

      const loginRes = await loginPOST(
        createJsonPostRequest('http://localhost:3003/api/auth/login', {
          email: 'backfilled.trainee@example.com',
          password: 'Admin123',
        })
      );

      expect(loginRes.status).toBe(200);
      const body = await loginRes.json();
      expect(body.success).toBe(true);
      expect(body.data.user.tenantId).toBe(TENANT_A_ID);
      expect(body.data.user.displayName).toBe('Backfilled Trainee');
    });
  });
});
