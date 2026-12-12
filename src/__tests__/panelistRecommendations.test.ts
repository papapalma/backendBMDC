import { aggregateInventoryMetrics, computeItemMetrics } from '@/lib/inventoryMetrics';
import {
  DEFAULT_ACADEMIC_YEAR,
  countAcademicYearEnrollments,
  normalizeAcademicYearConfig,
  validateAcademicYearConfig,
} from '@/lib/academicYear';
import { createLendingSchema } from '@/utils/validators';

// Mock dependencies for PUT /api/sessions/[id] route tests
const mockGetSessionById = jest.fn();
const mockUpdateSession = jest.fn();
const mockDeleteSession = jest.fn();
const mockNotifyScheduleChange = jest.fn();
const mockLogAction = jest.fn();
const mockAnnouncementInsert = jest.fn();

jest.mock('@/services/sessionService', () => ({
  sessionService: {
    getSessionById: (...args: any[]) => mockGetSessionById(...args),
    updateSession: (...args: any[]) => mockUpdateSession(...args),
    deleteSession: (...args: any[]) => mockDeleteSession(...args),
  },
}));

jest.mock('@/services/notificationService', () => ({
  notifyScheduleChange: (...args: any[]) => mockNotifyScheduleChange(...args),
}));

jest.mock('@/services/activityLogService', () => ({
  activityLogService: {
    logAction: (...args: any[]) => mockLogAction(...args),
  },
}));

jest.mock('@/middleware/auth', () => ({
  requireRoleAsync: jest.fn(async () => ({
    user: {
      userId: 'admin-1',
      role: 'local_admin',
      tenantId: 'tenant-1',
    },
  })),
}));

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      insert: (...args: any[]) => mockAnnouncementInsert(...args),
    })),
  },
}));

import { PUT as putSession } from '@/app/api/sessions/[id]/route';

describe('Panelist Recommendations — Backend Verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNotifyScheduleChange.mockResolvedValue([]);
    mockLogAction.mockResolvedValue(undefined);
    mockAnnouncementInsert.mockResolvedValue({ data: { id: 'ann-1' }, error: null });
  });

  describe('Sheryl #11 & Nicko #8 — Inventory Metrics Parity (Borrowed excludes Repair & Unserviceable)', () => {
    it('computes identical borrowed, available, repair, unserviceable, and returned counts from item_units', () => {
      const items = [
        { id: 'item-1', quantity: 10, available_quantity: 5, status: 'available' },
        { id: 'item-2', quantity: 4, available_quantity: 1, status: 'low_stock' },
      ];

      // item-1: 5 available, 2 borrowed, 2 repair, 1 non_functional (total 10)
      // Old broken formula (quantity - available) would report borrowed = 5 instead of 2!
      const unitsByItem = new Map<string, Array<{ status: string }>>([
        [
          'item-1',
          [
            { status: 'available' },
            { status: 'available' },
            { status: 'available' },
            { status: 'available' },
            { status: 'available' },
            { status: 'borrowed' },
            { status: 'borrowed' },
            { status: 'repair' },
            { status: 'repair' },
            { status: 'non_functional' },
          ],
        ],
        [
          'item-2',
          [
            { status: 'available' },
            { status: 'borrowed' },
            { status: 'non_functional' },
            { status: 'non_functional' },
          ],
        ],
      ]);

      const returnedByItem = new Map<string, number>([
        ['item-1', 7],
        ['item-2', 3],
      ]);

      const item1Metrics = computeItemMetrics(items[0], unitsByItem.get('item-1'), 7);
      expect(item1Metrics).toEqual({
        stocks: 10,
        borrowed: 2,
        returned: 7,
        available: 5,
        repair: 2,
        nonFunctional: 1,
        unserviceable: 1,
      });

      const totals = aggregateInventoryMetrics(items, unitsByItem, returnedByItem);
      expect(totals).toEqual({
        totalItems: 2,
        totalQuantity: 14,
        availableQuantity: 6,
        borrowedQuantity: 3, // NOT 14 - 6 = 8!
        returnedQuantity: 10,
        repairQuantity: 2,
        nonFunctionalQuantity: 3,
        unserviceableQuantity: 3,
      });
      expect(
        totals.availableQuantity +
          totals.borrowedQuantity +
          totals.repairQuantity +
          totals.unserviceableQuantity
      ).toBe(totals.totalQuantity);
    });

    it('uses pre-enriched counts from itemService.getAllItems without inflating borrowed', () => {
      const enrichedItems = [
        {
          id: 'item-1',
          quantity: 8,
          stocks: 8,
          available_quantity: 3,
          borrowed_count: 1,
          returned_count: 4,
          repair_count: 2,
          non_functional_count: 2,
        },
      ];

      const totals = aggregateInventoryMetrics(enrichedItems);
      expect(totals.borrowedQuantity).toBe(1);
      expect(totals.repairQuantity).toBe(2);
      expect(totals.unserviceableQuantity).toBe(2);
      expect(totals.returnedQuantity).toBe(4);
      expect(totals.availableQuantity).toBe(3);
    });
  });

  describe('Sheryl #10 — Configurable Academic Year & Enrollment Window', () => {
    it('defaults to AY 2026–2027 and validates startDate <= endDate', () => {
      expect(normalizeAcademicYearConfig(null)).toEqual(DEFAULT_ACADEMIC_YEAR);
      expect(DEFAULT_ACADEMIC_YEAR.label).toContain('2026–2027');

      expect(
        validateAcademicYearConfig({
          label: 'AY 2026–2027',
          startDate: '2027-06-01',
          endDate: '2026-05-31',
        })
      ).toMatch(/on or before/i);

      expect(
        validateAcademicYearConfig({
          label: 'AY 2026–2027',
          startDate: '2026-06-01',
          endDate: '2027-05-31',
        })
      ).toBeNull();
    });

    it('counts unique enrollments within the configured or custom AY date range without double-counting', () => {
      const enrollments = [
        { trainee_id: 'tr-1', status: 'enrolled', enrollment_date: '2026-07-15' },
        { trainee_id: 'tr-2', status: 'completed', enrollment_date: '2026-09-01' },
        { trainee_id: 'tr-3', status: 'dropped', enrollment_date: '2026-08-10' }, // excluded
        { trainee_id: 'tr-4', status: 'enrolled', enrollment_date: '2025-07-01' }, // outside AY 2026-2027
      ];
      const trainees = [
        { id: 'tr-1', status: 'active', enrollment_date: '2026-07-15' }, // already counted via enrollment
        { id: 'tr-5', status: 'active', created_at: '2026-10-05T08:00:00Z' }, // direct trainee without enrollment row
      ];

      const summary = countAcademicYearEnrollments(
        enrollments,
        trainees,
        '2026-06-01',
        '2027-05-31'
      );

      expect(summary).toEqual({
        enrolledCount: 3, // tr-1, tr-2, tr-5
        activeCount: 2,   // tr-1, tr-5
        completedCount: 1, // tr-2
      });
    });
  });

  describe('Sheryl #6 — Session Cancellation & Postponement Notifications', () => {
    const buildPutRequest = (body: Record<string, unknown>) =>
      new Request('http://localhost:3003/api/sessions/sess-1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }) as any;

    it('triggers notifyScheduleChange and persists an in-app announcement when status transitions to cancelled', async () => {
      mockGetSessionById.mockResolvedValue({
        id: 'sess-1',
        program_id: 'prog-1',
        tenant_id: 'tenant-1',
        title: 'Welding Lab 1',
        session_date: '2026-12-15',
        start_time: '09:00:00',
        end_time: '12:00:00',
        status: 'scheduled',
        program: { id: 'prog-1', name: 'SMAW NC II', tenant_id: 'tenant-1' },
      });
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        program_id: 'prog-1',
        tenant_id: 'tenant-1',
        title: 'Welding Lab 1',
        session_date: '2026-12-15',
        start_time: '09:00:00',
        end_time: '12:00:00',
        status: 'cancelled',
      });

      const res = await putSession(
        buildPutRequest({ status: 'cancelled', reason: 'Typhoon advisory' }),
        { params: Promise.resolve({ id: 'sess-1' }) }
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.notificationTriggered).toBe(true);
      expect(mockNotifyScheduleChange).toHaveBeenCalledTimes(1);
      expect(mockNotifyScheduleChange).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          programId: 'prog-1',
          programName: 'SMAW NC II',
          changeDescription: expect.stringContaining('cancelled'),
        })
      );
      expect(mockNotifyScheduleChange.mock.calls[0][0].changeDescription).toContain(
        'Typhoon advisory'
      );
      expect(mockAnnouncementInsert).toHaveBeenCalledTimes(1);
      expect(mockAnnouncementInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Session Cancelled: SMAW NC II',
          is_published: true,
          tenant_id: 'tenant-1',
        })
      );
    });

    it('does not re-notify when updating an already cancelled session or regular title edits', async () => {
      mockGetSessionById.mockResolvedValue({
        id: 'sess-1',
        program_id: 'prog-1',
        tenant_id: 'tenant-1',
        title: 'Welding Lab 1',
        session_date: '2026-12-15',
        start_time: '09:00:00',
        end_time: '12:00:00',
        status: 'cancelled',
        program: { id: 'prog-1', name: 'SMAW NC II', tenant_id: 'tenant-1' },
      });
      mockUpdateSession.mockResolvedValue({
        id: 'sess-1',
        program_id: 'prog-1',
        status: 'cancelled',
      });

      const res = await putSession(buildPutRequest({ status: 'cancelled' }), {
        params: Promise.resolve({ id: 'sess-1' }),
      });
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.notificationTriggered).toBe(false);
      expect(mockNotifyScheduleChange).not.toHaveBeenCalled();
      expect(mockAnnouncementInsert).not.toHaveBeenCalled();
    });
  });

  describe('Sheryl #7 — Borrowing Slip Contact Person Validation', () => {
    it('accepts optional contact_person and contact_person_number on lending creation', () => {
      const validWithContactPerson = createLendingSchema.safeParse({
        borrower_name: 'Juan Dela Cruz',
        borrower_contact: '09171234567',
        borrower_address: 'Bongabong, Oriental Mindoro',
        borrower_id_photo_path: '/uploads/id.jpg',
        co_borrower_name: 'Maria Clara',
        co_borrower_address: 'Bongabong',
        co_borrower_contact: '09181234567',
        contact_person: 'Pedro Penduko',
        contact_person_number: '09191234567',
        unit_ids: ['11111111-1111-4111-8111-111111111111'],
        expected_return_date: '2026-12-20',
      });
      expect(validWithContactPerson.success).toBe(true);

      const validWithoutContactPerson = createLendingSchema.safeParse({
        borrower_name: 'Juan Dela Cruz',
        borrower_contact: '09171234567',
        borrower_address: 'Bongabong, Oriental Mindoro',
        borrower_id_photo_path: '/uploads/id.jpg',
        co_borrower_name: 'Maria Clara',
        co_borrower_address: 'Bongabong',
        co_borrower_contact: '09181234567',
        unit_ids: ['11111111-1111-4111-8111-111111111111'],
        expected_return_date: '2026-12-20',
      });
      expect(validWithoutContactPerson.success).toBe(true);
    });
  });
});
