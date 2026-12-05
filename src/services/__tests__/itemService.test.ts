import {
  ItemService,
  computeStockSummary,
  formatUnitCode,
  buildUnitQRCode,
} from '../itemService';
import { db } from '@/lib/db';
import { supabaseAdmin } from '@/lib/supabase-admin';

jest.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

jest.mock('@/lib/db', () => ({
  db: {
    update: jest.fn(),
  },
}));

jest.mock('@/utils/fileUpload', () => ({
  ensureThumbnailForImagePath: jest.fn().mockResolvedValue(null),
  deleteImageWithThumbnail: jest.fn().mockResolvedValue(undefined),
}));

describe('ItemService.updateItem', () => {
  let itemService: ItemService;

  beforeEach(() => {
    jest.clearAllMocks();
    itemService = new ItemService();
  });

  it('adjusts available_quantity when total quantity is updated with 0 items borrowed', async () => {
    const existing = {
      id: 'item-1',
      name: 'Drill',
      quantity: 10,
      available_quantity: 10,
      minimum_quantity: 2,
      status: 'available' as const,
      category: 'Tools',
      location: 'Shelf A',
      unit: 'piece(s)',
    };

    jest.spyOn(itemService, 'getItemById').mockResolvedValue(existing as any);
    (db.update as jest.Mock).mockImplementation((_table, _id, updateData) =>
      Promise.resolve({ ...existing, ...updateData })
    );

    const result = await itemService.updateItem('item-1', { quantity: 5 });

    expect(db.update).toHaveBeenCalledWith('items', 'item-1', expect.objectContaining({
      quantity: 5,
      available_quantity: 5,
      status: 'available',
    }));
    expect(result.available_quantity).toBe(5);
  });

  it('adjusts available_quantity preserving active borrowings when total quantity increases', async () => {
    // 10 total, 7 available => 3 borrowed
    const existing = {
      id: 'item-1',
      name: 'Drill',
      quantity: 10,
      available_quantity: 7,
      minimum_quantity: 2,
      status: 'available' as const,
    };

    jest.spyOn(itemService, 'getItemById').mockResolvedValue(existing as any);
    (db.update as jest.Mock).mockImplementation((_table, _id, updateData) =>
      Promise.resolve({ ...existing, ...updateData })
    );

    // Increase total to 15 => new available should be 15 - 3 = 12
    await itemService.updateItem('item-1', { quantity: 15 });

    expect(db.update).toHaveBeenCalledWith('items', 'item-1', expect.objectContaining({
      quantity: 15,
      available_quantity: 12,
    }));
  });

  it('adjusts available_quantity preserving active borrowings when total quantity decreases safely', async () => {
    // 10 total, 7 available => 3 borrowed
    const existing = {
      id: 'item-1',
      name: 'Drill',
      quantity: 10,
      available_quantity: 7,
      minimum_quantity: 5,
      status: 'available' as const,
    };

    jest.spyOn(itemService, 'getItemById').mockResolvedValue(existing as any);
    (db.update as jest.Mock).mockImplementation((_table, _id, updateData) =>
      Promise.resolve({ ...existing, ...updateData })
    );

    // Decrease total to 6 => new available should be 6 - 3 = 3 <= min_qty 5 => 'low_stock'
    await itemService.updateItem('item-1', { quantity: 6 });

    expect(db.update).toHaveBeenCalledWith('items', 'item-1', expect.objectContaining({
      quantity: 6,
      available_quantity: 3,
      status: 'low_stock',
    }));
  });

  it('throws an error if attempting to reduce total quantity below currently borrowed items', async () => {
    // 10 total, 6 available => 4 borrowed
    const existing = {
      id: 'item-1',
      name: 'Drill',
      quantity: 10,
      available_quantity: 6,
      minimum_quantity: 2,
    };

    jest.spyOn(itemService, 'getItemById').mockResolvedValue(existing as any);

    await expect(itemService.updateItem('item-1', { quantity: 3 })).rejects.toThrow(
      'Cannot reduce quantity to 3. There are currently 4 item(s) on loan.'
    );
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does not touch available_quantity if quantity is not provided in update payload', async () => {
    const existing = {
      id: 'item-1',
      name: 'Drill',
      quantity: 10,
      available_quantity: 6,
      minimum_quantity: 2,
    };

    jest.spyOn(itemService, 'getItemById').mockResolvedValue(existing as any);
    (db.update as jest.Mock).mockImplementation((_table, _id, updateData) =>
      Promise.resolve({ ...existing, ...updateData })
    );

    await itemService.updateItem('item-1', { name: 'Hammer' });

    expect(db.update).toHaveBeenCalledWith('items', 'item-1', expect.not.objectContaining({
      available_quantity: expect.anything(),
    }));
  });
});

describe('Per-unit stock calculations and QR code helpers', () => {
  it('formats zero-padded unit codes (001, 002, 010, 100)', () => {
    expect(formatUnitCode(1)).toBe('001');
    expect(formatUnitCode(2)).toBe('002');
    expect(formatUnitCode(10)).toBe('010');
    expect(formatUnitCode(100)).toBe('100');
  });

  it('builds deterministic unique unit QR codes per tenant and item', () => {
    const qr1 = buildUnitQRCode('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '11111111-2222-3333-4444-555555555555', 1);
    const qr2 = buildUnitQRCode('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '11111111-2222-3333-4444-555555555555', 2);
    const qrOtherItemSamePrefix = buildUnitQRCode('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '11111111-2222-3333-4444-666666666666', 1);
    expect(qr1).toBe('UNIT-AAAAAAAA-11111111222233334444555555555555-001');
    expect(qr2).toBe('UNIT-AAAAAAAA-11111111222233334444555555555555-002');
    expect(qr1).not.toBe(qr2);
    expect(qr1).not.toBe(qrOtherItemSamePrefix);
  });

  it('computes Available = Stocks - Borrowed - Repair - Non-functional accurately', () => {
    const summary = computeStockSummary([
      { status: 'available' },
      { status: 'available' },
      { status: 'borrowed' },
      { status: 'borrowed' },
      { status: 'repair' },
      { status: 'non_functional' },
    ]);

    expect(summary).toEqual({
      stocks: 6,
      borrowed_count: 2,
      repair_count: 1,
      non_functional_count: 1,
      available_quantity: 2,
    });
  });

  it('rejects changing status on a unit that is currently borrowed', async () => {
    const svc = new ItemService();
    jest.spyOn(svc, 'getItemById').mockResolvedValue({
      id: 'item-1',
      tenant_id: 'tenant-1',
      name: 'Laptop',
    } as any);

    (supabaseAdmin.from as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            maybeSingle: jest.fn().mockResolvedValue({
              data: { id: 'unit-1', item_id: 'item-1', unit_code: '001', status: 'borrowed', condition: 'Good' },
              error: null,
            }),
          }),
        }),
      }),
    });

    await expect(
      svc.updateItemUnit(null, 'item-1', 'unit-1', { status: 'repair' }, 'user-1')
    ).rejects.toThrow('Cannot change unit status while it is currently borrowed');
  });

  it('allows saving an individual unit image_path without logging a status movement', async () => {
    const svc = new ItemService();
    jest.spyOn(svc, 'getItemById').mockResolvedValue({
      id: 'item-1',
      tenant_id: 'tenant-1',
      name: 'Laptop',
      image_path: '/uploads/tenant-1/images/items/parent.jpg',
    } as any);
    jest.spyOn(svc, 'getStockSnapshot').mockResolvedValue({
      stocks: 2,
      borrowed_count: 0,
      available_quantity: 2,
      repair_count: 0,
      non_functional_count: 0,
    });
    jest.spyOn(svc, 'recalculateItemStock').mockResolvedValue({
      stocks: 2,
      borrowed_count: 0,
      available_quantity: 2,
      repair_count: 0,
      non_functional_count: 0,
    });
    const movementSpy = jest.spyOn(svc, 'recordStockMovement').mockResolvedValue(undefined);

    (supabaseAdmin.from as jest.Mock).mockReturnValue({
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            maybeSingle: jest.fn().mockResolvedValue({
              data: { id: 'unit-1', item_id: 'item-1', unit_code: '001', status: 'available', condition: 'Good', image_path: null },
              error: null,
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({
            single: jest.fn().mockResolvedValue({
              data: {
                id: 'unit-1',
                item_id: 'item-1',
                unit_code: '001',
                status: 'available',
                condition: 'Good',
                image_path: '/uploads/tenant-1/images/items/unit_001.jpg',
              },
              error: null,
            }),
          }),
        }),
      }),
    });

    const res = await svc.updateItemUnit(
      null,
      'item-1',
      'unit-1',
      { image_path: '/uploads/tenant-1/images/items/unit_001.jpg' },
      'user-1'
    );

    expect(res.unit.image_path).toBe('/uploads/tenant-1/images/items/unit_001.jpg');
    expect(movementSpy).not.toHaveBeenCalled();
  });
});
