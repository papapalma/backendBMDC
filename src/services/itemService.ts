import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds, fetchAllRows } from '@/lib/supabasePagination';
import { db } from '@/lib/db';
import { Item, ItemCondition, ItemUnit, ItemUnitStatus, Lending, StockMovement } from '@/types';
import { CreateItemInput, UpdateItemInput, UpdateItemUnitInput } from '@/utils/validators';
import { deleteImageWithThumbnail, ensureThumbnailForImagePath } from '@/utils/fileUpload';
import { TenantContext } from '@/middleware/tenantContext';

export interface ItemStockSnapshot {
  stocks: number;
  borrowed_count: number;
  available_quantity: number;
  repair_count: number;
  non_functional_count: number;
}

export interface ScanQRCodeResult {
  item: Item;
  unit: ItemUnit | null;
  activeLending: Lending | null;
}

export function formatUnitCode(unitNumber: number): string {
  return String(unitNumber).padStart(3, '0');
}

export function buildUnitQRCode(tenantId: string | undefined, itemId: string, unitNumber: number): string {
  const tenantPrefix = tenantId ? tenantId.replace(/-/g, '').substring(0, 8).toUpperCase() : 'GLOBAL';
  const itemKey = itemId.replace(/-/g, '').toUpperCase();
  return `UNIT-${tenantPrefix}-${itemKey}-${formatUnitCode(unitNumber)}`;
}

/**
 * Computes item stock metrics directly from unit records:
 *   Available = Stocks - Borrowed - Repair - Non-functional
 */
export function computeStockSummary(units: Array<{ status: ItemUnitStatus | string }>): ItemStockSnapshot {
  const stocks = units.length;
  let borrowed_count = 0;
  let repair_count = 0;
  let non_functional_count = 0;

  for (const unit of units) {
    if (unit.status === 'borrowed') borrowed_count++;
    else if (unit.status === 'repair') repair_count++;
    else if (unit.status === 'non_functional') non_functional_count++;
  }

  const available_quantity = Math.max(0, stocks - borrowed_count - repair_count - non_functional_count);
  return {
    stocks,
    borrowed_count,
    available_quantity,
    repair_count,
    non_functional_count,
  };
}

export class ItemService {
  private async withThumbnail(item: Item): Promise<Item> {
    return {
      ...item,
      thumbnail_path: await ensureThumbnailForImagePath(item.image_path ?? null),
    };
  }

  private normalizeCondition(condition?: string | null): ItemCondition {
    if (condition === 'New' || condition === 'Good' || condition === 'Fair' || condition === 'Poor' || condition === 'Damaged') {
      return condition;
    }
    return 'Good';
  }

  async getAllItems(context: TenantContext | null, filters?: {
    category?: string;
    status?: string;
    search?: string;
    includeDeleted?: boolean;
  }): Promise<Item[]> {
    const buildItemsQuery = () => {
      let q = supabaseAdmin.from('items').select('*');

      if (context && !context.isSuperAdmin) {
        q = q.eq('tenant_id', context.tenantId);
      }

      if (!filters?.includeDeleted) {
        q = q.is('deleted_at', null);
      }

      if (filters?.category) {
        q = q.eq('category', filters.category);
      }

      if (filters?.status) {
        q = q.eq('status', filters.status);
      }

      if (filters?.search) {
        q = q.or(`name.ilike.%${filters.search}%,description.ilike.%${filters.search}%`);
      }

      return q.order('created_at', { ascending: false });
    };

    const items = await fetchAllRows<Item>(buildItemsQuery);
    if (items.length === 0) return [];

    // Chunked + paginated fetch prevents HTTP 414 and silent 1,000-row unit truncation
    const [unitChunkRows, returnedChunkRows] = await Promise.all([
      Promise.all(
        chunkIds(items.map((i) => i.id), 150).map((itemChunk) =>
          fetchAllRows<{ item_id: string; status: string }>(() =>
            supabaseAdmin
              .from('item_units')
              .select('item_id, status')
              .in('item_id', itemChunk)
          )
        )
      ),
      Promise.all(
        chunkIds(items.map((i) => i.id), 150).map((itemChunk) =>
          fetchAllRows<{ item_id: string; quantity: number }>(() =>
            supabaseAdmin
              .from('lendings')
              .select('item_id, quantity')
              .in('item_id', itemChunk)
              .eq('status', 'returned')
          )
        )
      ),
    ]);

    const unitsByItem = new Map<string, Array<{ status: string }>>();
    for (const row of unitChunkRows.flat()) {
      const list = unitsByItem.get(row.item_id) || [];
      list.push({ status: row.status });
      unitsByItem.set(row.item_id, list);
    }

    const returnedByItem = new Map<string, number>();
    for (const row of returnedChunkRows.flat()) {
      returnedByItem.set(row.item_id, (returnedByItem.get(row.item_id) || 0) + (row.quantity || 1));
    }

    return Promise.all(
      items.map(async (item) => {
        const unitRows = unitsByItem.get(item.id);
        const returned_count = returnedByItem.get(item.id) || 0;

        let enriched: Item;
        if (unitRows && unitRows.length > 0) {
          const summary = computeStockSummary(unitRows);
          enriched = {
            ...item,
            quantity: summary.stocks,
            stocks: summary.stocks,
            borrowed_count: summary.borrowed_count,
            returned_count,
            repair_count: summary.repair_count,
            non_functional_count: summary.non_functional_count,
            available_quantity: summary.available_quantity,
          };
        } else {
          const borrowedFallback = Math.max(0, (item.quantity || 0) - (item.available_quantity || 0));
          enriched = {
            ...item,
            stocks: item.quantity || 0,
            borrowed_count: borrowedFallback,
            returned_count,
            repair_count: 0,
            non_functional_count: 0,
          };
        }

        return this.withThumbnail(enriched);
      })
    );
  }

  async getItemById(
    context: TenantContext | null,
    id: string,
    options?: { includeUnits?: boolean; includeMovements?: boolean }
  ): Promise<Item | null> {
    let query = supabaseAdmin.from('items').select('*').eq('id', id).is('deleted_at', null);

    // Apply tenant filtering for non-super-admin users
    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    const { data, error } = await query.maybeSingle();

    if (error && error.code !== 'PGRST116') throw error;

    if (!data) {
      return null;
    }

    let item = await this.withThumbnail(data as Item);

    if (options?.includeUnits || options?.includeMovements) {
      const [units, returnedRes, movements] = await Promise.all([
        options.includeUnits ? this.getUnitsRaw(id) : Promise.resolve(undefined),
        supabaseAdmin
          .from('lendings')
          .select('quantity')
          .eq('item_id', id)
          .eq('status', 'returned'),
        options.includeMovements ? this.getItemMovementsRaw(id) : Promise.resolve(undefined),
      ]);

      const returned_count = !returnedRes.error && Array.isArray(returnedRes.data)
        ? (returnedRes.data as Array<{ quantity: number }>).reduce((acc, r) => acc + (r.quantity || 1), 0)
        : 0;

      if (units && units.length > 0) {
        const summary = computeStockSummary(units);
        item = {
          ...item,
          quantity: summary.stocks,
          stocks: summary.stocks,
          borrowed_count: summary.borrowed_count,
          returned_count,
          repair_count: summary.repair_count,
          non_functional_count: summary.non_functional_count,
          available_quantity: summary.available_quantity,
          units,
        };
      } else {
        item = {
          ...item,
          stocks: item.quantity || 0,
          borrowed_count: Math.max(0, (item.quantity || 0) - (item.available_quantity || 0)),
          returned_count,
          repair_count: 0,
          non_functional_count: 0,
          ...(units ? { units } : {}),
        };
      }

      if (movements) {
        item = { ...item, movements };
      }
    }

    return item;
  }

  private async withUnitThumbnail(unit: ItemUnit): Promise<ItemUnit> {
    if (!unit.image_path) {
      return { ...unit, thumbnail_path: null };
    }
    return {
      ...unit,
      thumbnail_path: await ensureThumbnailForImagePath(unit.image_path),
    };
  }

  private async getUnitsRaw(itemId: string): Promise<ItemUnit[]> {
    const table = supabaseAdmin.from('item_units');
    if (!table || typeof table.select !== 'function') return [];
    const { data, error } = await table
      .select('*')
      .eq('item_id', itemId)
      .order('unit_number', { ascending: true });

    if (error) return [];
    const rows = (data || []) as ItemUnit[];
    return Promise.all(rows.map((u) => this.withUnitThumbnail(u)));
  }

  private async getItemMovementsRaw(itemId: string): Promise<StockMovement[]> {
    const table = supabaseAdmin.from('inventory_stock_movements');
    if (!table || typeof table.select !== 'function') return [];
    const { data, error } = await table
      .select(`
        *,
        unit:item_units(id, unit_code)
      `)
      .eq('item_id', itemId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) return [];
    return (data || []) as StockMovement[];
  }

  async getItemUnits(context: TenantContext | null, itemId: string): Promise<ItemUnit[] | null> {
    const item = await this.getItemById(context, itemId);
    if (!item) return null;
    return this.getUnitsRaw(itemId);
  }

  async getItemMovements(context: TenantContext | null, itemId: string): Promise<StockMovement[] | null> {
    const item = await this.getItemById(context, itemId);
    if (!item) return null;
    return this.getItemMovementsRaw(itemId);
  }

  async syncUnitsForItem(
    itemId: string,
    tenantId: string | undefined,
    targetQuantity: number,
    defaultCondition?: string | null
  ): Promise<ItemUnit[]> {
    const existingUnits = await this.getUnitsRaw(itemId);
    const currentCount = existingUnits.length;
    const normalizedCondition = this.normalizeCondition(defaultCondition);

    if (targetQuantity > currentCount) {
      const maxNum = existingUnits.reduce((max, u) => Math.max(max, u.unit_number), 0);
      const toInsert: Array<Record<string, unknown>> = [];
      const addCount = targetQuantity - currentCount;

      for (let i = 1; i <= addCount; i++) {
        const unitNumber = maxNum + i;
        toInsert.push({
          tenant_id: tenantId,
          item_id: itemId,
          unit_number: unitNumber,
          unit_code: formatUnitCode(unitNumber),
          qr_code: buildUnitQRCode(tenantId, itemId, unitNumber),
          status: 'available',
          condition: normalizedCondition,
        });
      }

      const { error } = await supabaseAdmin.from('item_units').insert(toInsert);
      if (error) throw error;
    } else if (targetQuantity < currentCount) {
      const removeCount = currentCount - targetQuantity;
      // Only available units (highest unit_number first) may be removed
      const removable = existingUnits
        .filter((u) => u.status === 'available')
        .sort((a, b) => b.unit_number - a.unit_number);

      if (removable.length < removeCount) {
        const lockedCount = currentCount - removable.length;
        throw new Error(
          `Cannot reduce quantity to ${targetQuantity}. ${lockedCount} unit(s) are currently borrowed, under repair, or non-functional.`
        );
      }

      const idsToDelete = removable.slice(0, removeCount).map((u) => u.id);
      for (const deleteChunk of chunkIds(idsToDelete, 150)) {
        const { error } = await supabaseAdmin.from('item_units').delete().in('id', deleteChunk);
        if (error) throw error;
      }
    }

    return this.getUnitsRaw(itemId);
  }

  async getStockSnapshot(itemId: string): Promise<ItemStockSnapshot> {
    const units = await this.getUnitsRaw(itemId);
    if (units.length > 0) {
      return computeStockSummary(units);
    }

    const item = await this.getItemById(null, itemId);
    if (!item) {
      return { stocks: 0, borrowed_count: 0, available_quantity: 0, repair_count: 0, non_functional_count: 0 };
    }
    const stocks = item.quantity || 0;
    const available = item.available_quantity || 0;
    return {
      stocks,
      borrowed_count: Math.max(0, stocks - available),
      available_quantity: available,
      repair_count: 0,
      non_functional_count: 0,
    };
  }

  async recalculateItemStock(itemId: string): Promise<ItemStockSnapshot> {
    const item = await this.getItemById(null, itemId);
    if (!item) {
      throw new Error('Item not found');
    }

    const units = await this.getUnitsRaw(itemId);
    if (units.length === 0) {
      return {
        stocks: item.quantity,
        borrowed_count: Math.max(0, item.quantity - item.available_quantity),
        available_quantity: item.available_quantity,
        repair_count: 0,
        non_functional_count: 0,
      };
    }

    const summary = computeStockSummary(units);
    const status = this.calculateItemStatus(summary.available_quantity, item.minimum_quantity || 0);

    await db.update<Item>('items', itemId, {
      quantity: summary.stocks,
      available_quantity: summary.available_quantity,
      status,
    });

    return summary;
  }

  async recordStockMovement(movement: {
    tenant_id?: string;
    item_id: string;
    unit_id?: string | null;
    lending_id?: string | null;
    action: StockMovement['action'];
    condition_before?: string | null;
    condition_after?: string | null;
    unit_status_before?: string | null;
    unit_status_after?: string | null;
    before: ItemStockSnapshot;
    after: ItemStockSnapshot;
    notes?: string | null;
    performed_by?: string | null;
  }): Promise<void> {
    if (!movement.tenant_id) return;

    const { error } = await supabaseAdmin.from('inventory_stock_movements').insert({
      tenant_id: movement.tenant_id,
      item_id: movement.item_id,
      unit_id: movement.unit_id ?? null,
      lending_id: movement.lending_id ?? null,
      action: movement.action,
      condition_before: movement.condition_before ?? null,
      condition_after: movement.condition_after ?? null,
      unit_status_before: movement.unit_status_before ?? null,
      unit_status_after: movement.unit_status_after ?? null,
      stocks_before: movement.before.stocks,
      borrowed_before: movement.before.borrowed_count,
      available_before: movement.before.available_quantity,
      repair_before: movement.before.repair_count,
      non_functional_before: movement.before.non_functional_count,
      stocks_after: movement.after.stocks,
      borrowed_after: movement.after.borrowed_count,
      available_after: movement.after.available_quantity,
      repair_after: movement.after.repair_count,
      non_functional_after: movement.after.non_functional_count,
      notes: movement.notes ?? null,
      performed_by: movement.performed_by ?? null,
    });

    if (error) {
      console.error('Failed to record inventory stock movement:', error);
    }
  }

  async updateItemUnit(
    context: TenantContext | null,
    itemId: string,
    unitId: string,
    payload: UpdateItemUnitInput,
    userId: string
  ): Promise<{ unit: ItemUnit; summary: ItemStockSnapshot }> {
    const item = await this.getItemById(context, itemId);
    if (!item) {
      throw new Error('Item not found');
    }

    const { data: existingUnit, error: fetchError } = await supabaseAdmin
      .from('item_units')
      .select('*')
      .eq('id', unitId)
      .eq('item_id', itemId)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!existingUnit) {
      throw new Error('Item unit not found');
    }

    const currentUnit = existingUnit as ItemUnit;
    if (payload.status && currentUnit.status === 'borrowed') {
      throw new Error('Cannot change unit status while it is currently borrowed. Use the Return flow instead.');
    }

    const before = await this.getStockSnapshot(itemId);

    const updateFields: Record<string, unknown> = {};
    if (payload.status !== undefined) updateFields.status = payload.status;
    if (payload.condition !== undefined) updateFields.condition = payload.condition;
    if (payload.image_path !== undefined) updateFields.image_path = payload.image_path;
    if (payload.status_notes !== undefined) updateFields.status_notes = payload.status_notes;

    const { data: updatedUnit, error: updateError } = await supabaseAdmin
      .from('item_units')
      .update(updateFields)
      .eq('id', unitId)
      .select('*')
      .single();

    if (updateError) throw updateError;

    // Clean up replaced unit photo if it's distinct from the parent item's image
    const imageWasUpdated = Object.prototype.hasOwnProperty.call(payload, 'image_path');
    if (
      imageWasUpdated &&
      currentUnit.image_path &&
      payload.image_path !== currentUnit.image_path &&
      currentUnit.image_path !== item.image_path
    ) {
      await deleteImageWithThumbnail(currentUnit.image_path).catch(() => undefined);
    }

    const after = await this.recalculateItemStock(itemId);

    // Only log a stock/condition movement when status, condition, or notes changed
    if (payload.status !== undefined || payload.condition !== undefined || payload.status_notes !== undefined) {
      await this.recordStockMovement({
        tenant_id: item.tenant_id || currentUnit.tenant_id,
        item_id: itemId,
        unit_id: unitId,
        action: 'status_change',
        condition_before: currentUnit.condition,
        condition_after: (updatedUnit as ItemUnit).condition,
        unit_status_before: currentUnit.status,
        unit_status_after: (updatedUnit as ItemUnit).status,
        before,
        after,
        notes: payload.status_notes ?? null,
        performed_by: userId,
      });
    }

    const unitWithThumb = await this.withUnitThumbnail(updatedUnit as ItemUnit);
    return { unit: unitWithThumb, summary: after };
  }

  async createItem(itemData: CreateItemInput, userId: string, tenantId?: string): Promise<Item> {
    // Embed tenant_id in QR code for tenant-scoped asset tracking (Req 8.5, 17.5)
    const tenantPrefix = tenantId ? tenantId.replace(/-/g, '').substring(0, 8).toUpperCase() : 'GLOBAL';
    const qrCode = `ITEM-${tenantPrefix}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const newItem: Record<string, unknown> = {
      ...itemData,
      qr_code: qrCode,
      available_quantity: itemData.quantity,
      status: this.calculateItemStatus(itemData.quantity, itemData.minimum_quantity ?? 10),
      created_by: userId,
      // Map camelCase tenantId → snake_case tenant_id for DB (Req 8.1)
      ...(tenantId ? { tenant_id: tenantId } : {}),
    };

    const { data, error } = await supabaseAdmin
      .from('items')
      .insert(newItem)
      .select()
      .single();

    if (error) throw error;

    // Auto-create 001..N physical units with individual QR codes
    let units: ItemUnit[] = [];
    if (itemData.quantity > 0 && (tenantId || data.tenant_id)) {
      units = await this.syncUnitsForItem(
        data.id,
        tenantId || data.tenant_id,
        itemData.quantity,
        itemData.condition
      );
    }

    const withThumb = await this.withThumbnail(data as Item);
    return {
      ...withThumb,
      stocks: units.length || itemData.quantity,
      borrowed_count: 0,
      returned_count: 0,
      repair_count: 0,
      non_functional_count: 0,
      units,
    };
  }

  async updateItem(id: string, itemData: UpdateItemInput): Promise<Item> {
    const existingItem = await this.getItemById(null, id);
    if (!existingItem) {
      throw new Error('Item not found');
    }

    const updateData: any = { ...itemData };

    const existingUnits = await this.getUnitsRaw(id);
    if (existingUnits.length > 0 && itemData.quantity !== undefined) {
      // Unit-backed stock adjustment
      await this.syncUnitsForItem(
        id,
        existingItem.tenant_id,
        itemData.quantity,
        itemData.condition || existingItem.condition
      );
      const refreshedUnits = await this.getUnitsRaw(id);
      const summary = computeStockSummary(refreshedUnits);
      updateData.quantity = summary.stocks;
      updateData.available_quantity = summary.available_quantity;
      updateData.status = this.calculateItemStatus(
        summary.available_quantity,
        itemData.minimum_quantity ?? existingItem.minimum_quantity
      );
    } else {
      // Legacy fallback when item has no item_units rows yet
      const borrowedCount = Math.max(0, (existingItem.quantity || 0) - (existingItem.available_quantity || 0));

      if (itemData.quantity !== undefined) {
        if (itemData.quantity < borrowedCount) {
          throw new Error(`Cannot reduce quantity to ${itemData.quantity}. There are currently ${borrowedCount} item(s) on loan.`);
        }

        const newAvailableQuantity = Math.max(0, Math.min(itemData.quantity, itemData.quantity - borrowedCount));
        updateData.available_quantity = newAvailableQuantity;
        updateData.status = this.calculateItemStatus(
          newAvailableQuantity,
          itemData.minimum_quantity ?? existingItem.minimum_quantity
        );
      } else if (itemData.minimum_quantity !== undefined) {
        updateData.status = this.calculateItemStatus(
          existingItem.available_quantity,
          itemData.minimum_quantity
        );
      }
    }

    const imageWasUpdated = Object.prototype.hasOwnProperty.call(itemData, 'image_path');
    const updatedItem = await db.update<Item>('items', id, updateData);

    if (
      imageWasUpdated &&
      existingItem.image_path &&
      itemData.image_path !== existingItem.image_path
    ) {
      await deleteImageWithThumbnail(existingItem.image_path);
    }

    return this.withThumbnail(updatedItem);
  }

  async deleteItem(id: string): Promise<void> {
    const existingItem = await this.getItemById(null, id);
    if (!existingItem) {
      throw new Error('Item not found');
    }

    // Soft delete: set deleted_at timestamp instead of hard delete
    await db.update<Item>('items', id, {
      deleted_at: new Date().toISOString(),
    });
  }

  async updateItemQuantity(
    itemId: string,
    quantityChange: number,
    type: 'borrow' | 'return'
  ): Promise<Item> {
    const item = await this.getItemById(null, itemId);
    if (!item) {
      throw new Error('Item not found');
    }

    const newAvailableQuantity = type === 'borrow'
      ? item.available_quantity - quantityChange
      : item.available_quantity + quantityChange;

    if (newAvailableQuantity < 0) {
      throw new Error('Insufficient quantity available');
    }

    if (newAvailableQuantity > item.quantity) {
      throw new Error('Return quantity exceeds borrowed quantity');
    }

    const status = this.calculateItemStatus(newAvailableQuantity, item.minimum_quantity);

    const updatedItem = await db.update<Item>('items', itemId, {
      available_quantity: newAvailableQuantity,
      status,
    });

    return this.withThumbnail(updatedItem);
  }

  private calculateItemStatus(
    quantity: number,
    minimumQuantity: number
  ): 'available' | 'low_stock' | 'out_of_stock' {
    if (quantity === 0) return 'out_of_stock';
    if (quantity <= minimumQuantity) return 'low_stock';
    return 'available';
  }

  async getItemByQRCode(context: TenantContext | null, qrCode: string): Promise<Item | null> {
    let query = supabaseAdmin
      .from('items')
      .select('*')
      .eq('qr_code', qrCode)
      .is('deleted_at', null);

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    const { data, error } = await query.maybeSingle();

    if (error && error.code !== 'PGRST116') throw error;

    if (!data) {
      return null;
    }

    return this.withThumbnail(data as Item);
  }

  async scanByQRCode(context: TenantContext | null, qrCode: string): Promise<ScanQRCodeResult | null> {
    // 1. Check per-unit QR codes first (UNIT-...)
    let unitQuery = supabaseAdmin
      .from('item_units')
      .select('*')
      .eq('qr_code', qrCode);

    if (context && !context.isSuperAdmin) {
      unitQuery = unitQuery.eq('tenant_id', context.tenantId);
    }

    const { data: unitData, error: unitError } = await unitQuery.maybeSingle();

    if (!unitError && unitData) {
      const unit = unitData as ItemUnit;
      const item = await this.getItemById(context, unit.item_id, { includeUnits: true });
      if (!item) return null;

      let activeLending: Lending | null = null;
      if (unit.status === 'borrowed') {
        const { data: lendingRow } = await supabaseAdmin
          .from('lendings')
          .select('*, item:items(*), unit:item_units(*)')
          .eq('unit_id', unit.id)
          .in('status', ['active', 'overdue'])
          .order('lent_date', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (lendingRow) {
          activeLending = lendingRow as Lending;
        }
      }

      return { item, unit, activeLending };
    }

    // 2. Fallback to legacy item-level QR code
    const item = await this.getItemByQRCode(context, qrCode);
    if (!item) return null;

    const enrichedItem = await this.getItemById(context, item.id, { includeUnits: true });
    return {
      item: enrichedItem || item,
      unit: null,
      activeLending: null,
    };
  }
}

export const itemService = new ItemService();
