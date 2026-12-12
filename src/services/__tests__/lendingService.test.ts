import { LendingService } from '../lendingService';
import { itemService } from '../itemService';
import { borrowingSlipService } from '../borrowingSlipService';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { createLendingSchema, returnLendingSchema } from '@/utils/validators';

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

describe('Borrowing validators & LendingService (multi-unit + Before/After)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('createLendingSchema accountability validation', () => {
    const validPayload = {
      borrower_name: 'Juan Dela Cruz',
      borrower_contact: '09171234567',
      borrower_address: 'Brgy. Poblacion, Bongabong',
      borrower_id_photo_path: '/uploads/tenant-1/images/lendings/id.jpg',
      co_borrower_name: 'Maria Clara',
      co_borrower_address: 'Brgy. Malitbog, Bongabong',
      co_borrower_contact: '09189876543',
      unit_ids: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
      expected_return_date: '2027-01-15T00:00:00.000Z',
    };

    it('accepts a complete multi-unit borrow payload', () => {
      const parsed = createLendingSchema.safeParse(validPayload);
      expect(parsed.success).toBe(true);
    });

    it.each([
      'borrower_address',
      'borrower_id_photo_path',
      'co_borrower_name',
      'co_borrower_address',
      'co_borrower_contact',
    ])('rejects borrow payload when required field %s is missing', (field) => {
      const invalid = { ...validPayload, [field]: '' };
      const parsed = createLendingSchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
    });

    it('defaults returnLendingSchema return_status to available for one-click returns', () => {
      const parsed = returnLendingSchema.parse({});
      expect(parsed.return_status).toBe('available');
    });

    it('accepts repair and non_functional return statuses with condition_after', () => {
      expect(
        returnLendingSchema.parse({
          return_status: 'repair',
          condition_after: 'Poor',
          notes: 'Broken hinge',
        })
      ).toEqual({
        return_status: 'repair',
        condition_after: 'Poor',
        notes: 'Broken hinge',
      });

      expect(
        returnLendingSchema.parse({
          return_status: 'non_functional',
          condition_after: 'Damaged',
          notes: 'Does not power on',
        })
      ).toEqual({
        return_status: 'non_functional',
        condition_after: 'Damaged',
        notes: 'Does not power on',
      });
    });
  });

  describe('LendingService.returnLending Before & After recording', () => {
    it('auto-fills condition_after = condition_before on one-click normal return and logs stock movement', async () => {
      const svc = new LendingService();
      jest.spyOn(svc, 'getLendingById').mockResolvedValue({
        id: 'lending-1',
        tenant_id: 'tenant-1',
        item_id: 'item-1',
        unit_id: 'unit-1',
        borrowing_slip_id: 'slip-1',
        quantity: 1,
        status: 'active',
        condition_before: 'Good',
        notes: 'Initial note',
      } as any);

      jest.spyOn(itemService, 'getStockSnapshot').mockResolvedValue({
        stocks: 5,
        borrowed_count: 1,
        available_quantity: 4,
        repair_count: 0,
        non_functional_count: 0,
      });
      jest.spyOn(itemService, 'recalculateItemStock').mockResolvedValue({
        stocks: 5,
        borrowed_count: 0,
        available_quantity: 5,
        repair_count: 0,
        non_functional_count: 0,
      });
      const movementSpy = jest.spyOn(itemService, 'recordStockMovement').mockResolvedValue(undefined);
      const slipReturnSpy = jest.spyOn(borrowingSlipService, 'markAsReturned').mockResolvedValue({} as any);

      let unitUpdatePayload: any = null;
      let lendingUpdatePayload: any = null;

      (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
        if (table === 'item_units') {
          return {
            update: jest.fn((payload) => {
              unitUpdatePayload = payload;
              return { eq: jest.fn().mockResolvedValue({ error: null }) };
            }),
          };
        }
        if (table === 'lendings') {
          return {
            update: jest.fn((payload) => {
              lendingUpdatePayload = payload;
              return {
                eq: jest.fn().mockReturnValue({
                  select: jest.fn().mockReturnValue({
                    single: jest.fn().mockResolvedValue({
                      data: { id: 'lending-1', ...payload },
                      error: null,
                    }),
                  }),
                }),
              };
            }),
            select: jest.fn().mockReturnValue({
              eq: jest.fn().mockReturnValue({
                neq: jest.fn().mockResolvedValue({ count: 0, error: null }),
              }),
            }),
          };
        }
        return {};
      });

      await svc.returnLending('lending-1', { return_status: 'available' }, 'user-1');

      expect(unitUpdatePayload).toEqual({
        status: 'available',
        condition: 'Good',
        status_notes: null,
      });
      expect(lendingUpdatePayload).toEqual(
        expect.objectContaining({
          status: 'returned',
          condition_before: 'Good',
          condition_after: 'Good',
          return_status: 'available',
          available_before: 4,
          available_after: 5,
        })
      );
      expect(movementSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'return',
          condition_before: 'Good',
          condition_after: 'Good',
          unit_status_before: 'borrowed',
          unit_status_after: 'available',
        })
      );
      expect(slipReturnSpy).toHaveBeenCalledWith(null, 'slip-1', undefined);
    });

    it('marks unit as repair and keeps available stock deducted on Return with Issue', async () => {
      const svc = new LendingService();
      jest.spyOn(svc, 'getLendingById').mockResolvedValue({
        id: 'lending-2',
        tenant_id: 'tenant-1',
        item_id: 'item-1',
        unit_id: 'unit-2',
        borrowing_slip_id: 'slip-1',
        quantity: 1,
        status: 'active',
        condition_before: 'New',
      } as any);

      jest.spyOn(itemService, 'getStockSnapshot').mockResolvedValue({
        stocks: 5,
        borrowed_count: 1,
        available_quantity: 4,
        repair_count: 0,
        non_functional_count: 0,
      });
      jest.spyOn(itemService, 'recalculateItemStock').mockResolvedValue({
        stocks: 5,
        borrowed_count: 0,
        available_quantity: 4,
        repair_count: 1,
        non_functional_count: 0,
      });
      const movementSpy = jest.spyOn(itemService, 'recordStockMovement').mockResolvedValue(undefined);
      const slipReturnSpy = jest.spyOn(borrowingSlipService, 'markAsReturned').mockResolvedValue({} as any);

      let unitUpdatePayload: any = null;
      (supabaseAdmin.from as jest.Mock).mockImplementation((table: string) => {
        if (table === 'item_units') {
          return {
            update: jest.fn((payload) => {
              unitUpdatePayload = payload;
              return { eq: jest.fn().mockResolvedValue({ error: null }) };
            }),
          };
        }
        if (table === 'lendings') {
          return {
            update: jest.fn((payload) => ({
              eq: jest.fn().mockReturnValue({
                select: jest.fn().mockReturnValue({
                  single: jest.fn().mockResolvedValue({
                    data: { id: 'lending-2', ...payload },
                    error: null,
                  }),
                }),
              }),
            })),
            select: jest.fn().mockReturnValue({
              eq: jest.fn().mockReturnValue({
                // 1 sibling unit still active on the same unified slip -> slip must stay open!
                neq: jest.fn().mockResolvedValue({ count: 1, error: null }),
              }),
            }),
          };
        }
        return {};
      });

      await svc.returnLending(
        'lending-2',
        { return_status: 'repair', condition_after: 'Poor', notes: 'Loose power jack' },
        'user-1'
      );

      expect(unitUpdatePayload).toEqual({
        status: 'repair',
        condition: 'Poor',
        status_notes: 'Loose power jack',
      });
      expect(movementSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'return_repair',
          condition_before: 'New',
          condition_after: 'Poor',
          unit_status_after: 'repair',
        })
      );
      // Unified slip stays active until ALL its units return
      expect(slipReturnSpy).not.toHaveBeenCalled();
    });
  });
});
