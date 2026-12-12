import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds, fetchAllRows } from '@/lib/supabasePagination';
import { BorrowingSlip, BorrowingSlipItemSummary, Item, ItemUnit, Lending } from '@/types';
import { CreateLendingInput, ReturnLendingInput } from '@/utils/validators';
import { itemService } from './itemService';
import { borrowingSlipService } from './borrowingSlipService';
import { TenantContext } from '@/middleware/tenantContext';

export interface MultiLendingResult {
  id: string;
  slip: BorrowingSlip | null;
  lendings: Lending[];
  // Spread primary lending fields for backwards compatibility with single-item consumers
  [key: string]: unknown;
}

const LENDING_SELECT = `
  *,
  item:items(*),
  unit:item_units(*),
  slip:borrowing_slips!lendings_borrowing_slip_id_fkey(id, slip_number, status),
  trainee:trainees(*)
`;

export class LendingService {
  async getAllLendings(context: TenantContext | null, filters?: {
    trainee_id?: string;
    item_id?: string;
    status?: string;
    start_date?: string;
    end_date?: string;
    tenant_id?: string;
  }): Promise<Lending[]> {
    const endDateBound =
      filters?.end_date && /^\d{4}-\d{2}-\d{2}$/.test(filters.end_date)
        ? `${filters.end_date}T23:59:59.999+08:00`
        : filters?.end_date;

    return fetchAllRows<Lending>(() => {
      let query = supabaseAdmin.from('lendings').select(LENDING_SELECT);

      if (context && !context.isSuperAdmin) {
        query = query.eq('tenant_id', context.tenantId);
      }
      if (filters?.tenant_id) query = query.eq('tenant_id', filters.tenant_id);
      if (filters?.trainee_id) query = query.eq('trainee_id', filters.trainee_id);
      if (filters?.item_id) query = query.eq('item_id', filters.item_id);
      if (filters?.status) query = query.eq('status', filters.status);
      if (filters?.start_date) query = query.gte('lent_date', filters.start_date);
      if (endDateBound) query = query.lte('lent_date', endDateBound);

      return query.order('lent_date', { ascending: false });
    });
  }

  async getLendingById(context: TenantContext | null, id: string): Promise<Lending | null> {
    let query = supabaseAdmin
      .from('lendings')
      .select(LENDING_SELECT)
      .eq('id', id);

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    const { data, error } = await query.single();

    if (error) {
      if (error.code === 'PGRST116') return null;
      throw error;
    }
    return data as Lending;
  }

  /**
   * Create lending(s) for one or more specific units (multi-borrow) OR legacy item_id + quantity.
   * Always creates ONE unified Borrowing Slip grouping all checked-out units so every unit
   * can still be returned independently while sharing one receipt.
   */
  async createLending(
    lendingData: CreateLendingInput,
    userId: string,
    tenantId?: string
  ): Promise<MultiLendingResult> {
    // Resolve unit list: either explicit unit_ids[] or auto-pick available units for item_id
    let targetUnits: Array<{ unit: ItemUnit; item: Item }> = [];

    if (lendingData.unit_ids && lendingData.unit_ids.length > 0) {
      const uniqueUnitIds = Array.from(new Set(lendingData.unit_ids));

      const unitBatches = await Promise.all(
        chunkIds(uniqueUnitIds, 150).map(async (unitChunk) => {
          let unitQuery = supabaseAdmin
            .from('item_units')
            .select('*')
            .in('id', unitChunk);

          if (tenantId) {
            unitQuery = unitQuery.eq('tenant_id', tenantId);
          }

          const { data: unitRows, error: unitError } = await unitQuery;
          if (unitError) throw unitError;
          return (unitRows || []) as ItemUnit[];
        })
      );

      const units = unitBatches.flat();
      if (units.length !== uniqueUnitIds.length) {
        throw new Error('One or more selected item units were not found');
      }

      // Validate ALL units are available before mutating anything
      const unavailable = units.filter((u) => u.status !== 'available');
      if (unavailable.length > 0) {
        const codes = unavailable.map((u) => `#${u.unit_code} (${u.status})`).join(', ');
        throw new Error(`Cannot borrow unavailable unit(s): ${codes}`);
      }

      // Fetch parent items once per unique item_id
      const itemMap = new Map<string, Item>();
      for (const itemId of Array.from(new Set(units.map((u) => u.item_id)))) {
        const item = await itemService.getItemById(null, itemId);
        if (!item) throw new Error(`Item ${itemId} not found`);
        itemMap.set(itemId, item);
      }

      // Preserve requested order
      const unitById = new Map(units.map((u) => [u.id, u]));
      targetUnits = uniqueUnitIds.map((uid) => {
        const unit = unitById.get(uid)!;
        return { unit, item: itemMap.get(unit.item_id)! };
      });
    } else if (lendingData.item_id) {
      const qty = lendingData.quantity || 1;
      const item = await itemService.getItemById(
        tenantId ? { tenantId, isSuperAdmin: false, userId, role: 'staff_inventory_manager' } as TenantContext : null,
        lendingData.item_id
      );
      if (!item) throw new Error(`Item ${lendingData.item_id} not found`);

      const units = (await itemService.getItemUnits(null, item.id)) || [];
      if (units.length > 0) {
        const availableUnits = units.filter((u) => u.status === 'available');
        if (availableUnits.length < qty) {
          throw new Error(
            `Insufficient available units for "${item.name}". Requested: ${qty}, available: ${availableUnits.length}`
          );
        }
        targetUnits = availableUnits.slice(0, qty).map((unit) => ({ unit, item }));
      } else {
        // Legacy fallback when item has no item_units rows yet
        return this.createLegacySingleItemLending(lendingData, item, qty, userId, tenantId);
      }
    } else {
      throw new Error('At least one item unit must be selected');
    }

    const effectiveTenantId = tenantId || targetUnits[0].item.tenant_id;
    const summaryItems: BorrowingSlipItemSummary[] = targetUnits.map(({ unit, item }) => ({
      item_id: item.id,
      item_name: item.name,
      unit_id: unit.id,
      unit_code: unit.unit_code,
      condition_before: unit.condition,
      quantity: 1,
    }));

    const uniqueItemNames = Array.from(new Set(targetUnits.map(({ item }) => item.name)));
    const slipItemLabel =
      uniqueItemNames.length === 1
        ? uniqueItemNames[0]
        : `${uniqueItemNames[0]} + ${uniqueItemNames.length - 1} more`;

    // 1. Create ONE unified borrowing slip upfront
    let slip: BorrowingSlip | null = null;
    if (effectiveTenantId) {
      slip = await borrowingSlipService.createBorrowingSlip(
        {
          lending_id: null,
          item_id: targetUnits.length === 1 ? targetUnits[0].item.id : null,
          borrower_name: lendingData.borrower_name,
          item_name: slipItemLabel,
          due_date: lendingData.expected_return_date,
          quantity: targetUnits.length,
          item_description: targetUnits.length === 1 ? targetUnits[0].item.description : undefined,
          borrower_contact: lendingData.borrower_contact,
          borrower_address: lendingData.borrower_address,
          borrower_id_photo_path: lendingData.borrower_id_photo_path,
          co_borrower_name: lendingData.co_borrower_name,
          co_borrower_address: lendingData.co_borrower_address,
          co_borrower_contact: lendingData.co_borrower_contact,
          contact_person: lendingData.contact_person,
          contact_person_number: lendingData.contact_person_number,
          items_summary: summaryItems,
          notes: lendingData.notes,
        },
        userId,
        effectiveTenantId
      );
    }

    // 2. Claim each unit with an optimistic `.eq('status', 'available')` guard + rollback on failure
    const createdLendings: Lending[] = [];
    const claimedUnitIds: string[] = [];
    const touchedItemIds = new Set<string>();

    try {
      for (const { unit, item } of targetUnits) {
        const beforeSnapshot = await itemService.getStockSnapshot(item.id);

        const { data: claimedUnit, error: claimError } = await supabaseAdmin
          .from('item_units')
          .update({ status: 'borrowed' })
          .eq('id', unit.id)
          .eq('status', 'available')
          .select('*')
          .maybeSingle();

        if (claimError) throw claimError;
        if (!claimedUnit) {
          throw new Error(`Unit #${unit.unit_code} of "${item.name}" is no longer available`);
        }

        claimedUnitIds.push(unit.id);
        touchedItemIds.add(item.id);

        const afterSnapshot = await itemService.recalculateItemStock(item.id);

        const newLendingRow: Record<string, unknown> = {
          item_id: item.id,
          unit_id: unit.id,
          borrowing_slip_id: slip?.id ?? null,
          quantity: 1,
          expected_return_date: lendingData.expected_return_date,
          notes: lendingData.notes ?? null,
          status: 'active',
          lent_date: new Date().toISOString(),
          lent_by: userId,
          borrower_name: lendingData.borrower_name,
          borrower_contact: lendingData.borrower_contact,
          borrower_address: lendingData.borrower_address,
          borrower_id_photo_path: lendingData.borrower_id_photo_path,
          co_borrower_name: lendingData.co_borrower_name,
          co_borrower_address: lendingData.co_borrower_address,
          co_borrower_contact: lendingData.co_borrower_contact,
          ...(lendingData.contact_person ? { contact_person: lendingData.contact_person } : {}),
          ...(lendingData.contact_person_number ? { contact_person_number: lendingData.contact_person_number } : {}),
          condition_before: unit.condition || item.condition || 'Good',
          available_before: beforeSnapshot.available_quantity,
          available_after: afterSnapshot.available_quantity,
          ...(effectiveTenantId ? { tenant_id: effectiveTenantId } : {}),
          ...(lendingData.trainee_id ? { trainee_id: lendingData.trainee_id } : {}),
        };

        let { data: lending, error: lendingError } = await supabaseAdmin
          .from('lendings')
          .insert(newLendingRow)
          .select(LENDING_SELECT)
          .single();

        if (
          lendingError &&
          (lendingError.code === '42703' || lendingError.code === 'PGRST204') &&
          /contact_person/i.test(lendingError.message || '')
        ) {
          const { contact_person: _cp, contact_person_number: _cpn, ...fallbackRow } = newLendingRow;
          const retry = await supabaseAdmin
            .from('lendings')
            .insert(fallbackRow)
            .select(LENDING_SELECT)
            .single();
          lending = retry.data;
          lendingError = retry.error;
        }

        if (lendingError) throw lendingError;

        const created = lending as Lending;
        createdLendings.push(created);

        await itemService.recordStockMovement({
          tenant_id: effectiveTenantId,
          item_id: item.id,
          unit_id: unit.id,
          lending_id: created.id,
          action: 'borrow',
          condition_before: unit.condition,
          condition_after: unit.condition,
          unit_status_before: 'available',
          unit_status_after: 'borrowed',
          before: beforeSnapshot,
          after: afterSnapshot,
          notes: lendingData.notes || `Borrowed by ${lendingData.borrower_name}`,
          performed_by: userId,
        });
      }

      // Back-link primary lending_id on slip for single-unit backwards compatibility
      if (slip && createdLendings.length > 0) {
        await supabaseAdmin
          .from('borrowing_slips')
          .update({ lending_id: createdLendings[0].id })
          .eq('id', slip.id);
        slip = { ...slip, lending_id: createdLendings[0].id, lendings: createdLendings };
      }
    } catch (err) {
      // Best-effort rollback of any partial writes in this checkout
      if (createdLendings.length > 0) {
        for (const lendingChunk of chunkIds(createdLendings.map((l) => l.id), 150)) {
          await supabaseAdmin.from('lendings').delete().in('id', lendingChunk);
        }
      }
      if (claimedUnitIds.length > 0) {
        for (const unitChunk of chunkIds(claimedUnitIds, 150)) {
          await supabaseAdmin
            .from('item_units')
            .update({ status: 'available' })
            .in('id', unitChunk);
        }
      }
      for (const itemId of touchedItemIds) {
        await itemService.recalculateItemStock(itemId).catch(() => undefined);
      }
      if (slip) {
        await supabaseAdmin.from('borrowing_slips').delete().eq('id', slip.id);
      }
      throw err;
    }

    const primary = createdLendings[0];
    return {
      ...primary,
      id: primary.id,
      slip,
      lendings: createdLendings,
    };
  }

  private async createLegacySingleItemLending(
    lendingData: CreateLendingInput,
    itemDetails: Item,
    qty: number,
    userId: string,
    tenantId?: string
  ): Promise<MultiLendingResult> {
    if (itemDetails.available_quantity === 0) {
      throw new Error(`Item "${itemDetails.name}" is out of stock`);
    }
    if (itemDetails.available_quantity < qty) {
      throw new Error(
        `Insufficient quantity for "${itemDetails.name}". Requested: ${qty}, available: ${itemDetails.available_quantity}`
      );
    }

    const beforeSnapshot = await itemService.getStockSnapshot(itemDetails.id);
    const updatedItem = await itemService.updateItemQuantity(itemDetails.id, qty, 'borrow');
    const afterSnapshot = {
      ...beforeSnapshot,
      borrowed_count: beforeSnapshot.borrowed_count + qty,
      available_quantity: updatedItem.available_quantity,
    };

    const newLending: Record<string, unknown> = {
      item_id: itemDetails.id,
      quantity: qty,
      expected_return_date: lendingData.expected_return_date,
      notes: lendingData.notes ?? null,
      status: 'active',
      lent_date: new Date().toISOString(),
      lent_by: userId,
      borrower_name: lendingData.borrower_name,
      borrower_contact: lendingData.borrower_contact,
      borrower_address: lendingData.borrower_address,
      borrower_id_photo_path: lendingData.borrower_id_photo_path,
      co_borrower_name: lendingData.co_borrower_name,
      co_borrower_address: lendingData.co_borrower_address,
      co_borrower_contact: lendingData.co_borrower_contact,
      ...(lendingData.contact_person ? { contact_person: lendingData.contact_person } : {}),
      ...(lendingData.contact_person_number ? { contact_person_number: lendingData.contact_person_number } : {}),
      condition_before: itemDetails.condition || 'Good',
      available_before: beforeSnapshot.available_quantity,
      available_after: afterSnapshot.available_quantity,
      ...(tenantId ? { tenant_id: tenantId } : {}),
      ...(lendingData.trainee_id ? { trainee_id: lendingData.trainee_id } : {}),
    };

    let { data: lending, error } = await supabaseAdmin
      .from('lendings')
      .insert(newLending)
      .select(LENDING_SELECT)
      .single();

    if (
      error &&
      (error.code === '42703' || error.code === 'PGRST204') &&
      /contact_person/i.test(error.message || '')
    ) {
      const { contact_person: _cp, contact_person_number: _cpn, ...fallbackRow } = newLending;
      const retry = await supabaseAdmin
        .from('lendings')
        .insert(fallbackRow)
        .select(LENDING_SELECT)
        .single();
      lending = retry.data;
      error = retry.error;
    }

    if (error) throw error;

    let slip: BorrowingSlip | null = null;
    if (tenantId) {
      try {
        slip = await borrowingSlipService.createBorrowingSlip(
          {
            lending_id: lending.id,
            item_id: itemDetails.id,
            borrower_name: lendingData.borrower_name,
            item_name: itemDetails.name,
            due_date: lendingData.expected_return_date,
            quantity: qty,
            item_description: itemDetails.description,
            borrower_contact: lendingData.borrower_contact,
            borrower_address: lendingData.borrower_address,
            borrower_id_photo_path: lendingData.borrower_id_photo_path,
            co_borrower_name: lendingData.co_borrower_name,
            co_borrower_address: lendingData.co_borrower_address,
            co_borrower_contact: lendingData.co_borrower_contact,
            contact_person: lendingData.contact_person,
            contact_person_number: lendingData.contact_person_number,
            notes: lendingData.notes,
          },
          userId,
          tenantId
        );
        await supabaseAdmin
          .from('lendings')
          .update({ borrowing_slip_id: slip.id })
          .eq('id', lending.id);
      } catch (slipError) {
        console.error('Error creating borrowing slip:', slipError);
      }
    }

    return {
      ...(lending as Lending),
      id: lending.id,
      slip,
      lendings: [lending as Lending],
    };
  }

  /**
   * Return a borrowed unit/lending:
   * - One-click normal return: return_status='available', condition_after defaults to condition_before.
   * - Return with Issue: return_status='repair' | 'non_functional' + explicit condition_after & notes.
   * Logs Before & After stock/condition movement and updates unified Borrowing Slip when all units return.
   */
  async returnLending(
    id: string,
    returnData: ReturnLendingInput,
    userId: string,
    context?: TenantContext | null
  ): Promise<Lending> {
    const lending = await this.getLendingById(context ?? null, id);
    if (!lending) {
      throw new Error('Lending not found');
    }

    if (lending.status === 'returned') {
      throw new Error('Lending already returned');
    }

    const returnStatus = returnData.return_status || 'available';
    const conditionBefore = lending.condition_before || lending.unit?.condition || lending.item?.condition || 'Good';
    const conditionAfter = returnData.condition_after || conditionBefore;

    const beforeSnapshot = await itemService.getStockSnapshot(lending.item_id);
    let afterSnapshot = beforeSnapshot;

    if (lending.unit_id) {
      const unitUpdate: Record<string, unknown> = {
        status: returnStatus,
        condition: conditionAfter,
      };
      if (returnData.notes) {
        unitUpdate.status_notes = returnData.notes;
      } else if (returnStatus === 'available') {
        unitUpdate.status_notes = null;
      }

      const { error: unitErr } = await supabaseAdmin
        .from('item_units')
        .update(unitUpdate)
        .eq('id', lending.unit_id);

      if (unitErr) throw unitErr;

      afterSnapshot = await itemService.recalculateItemStock(lending.item_id);
    } else {
      // Legacy lending without unit_id: release borrowed units if unit table has them, else updateItemQuantity
      const units = (await itemService.getItemUnits(null, lending.item_id)) || [];
      if (units.length > 0) {
        const borrowedUnits = units.filter((u) => u.status === 'borrowed').slice(0, lending.quantity || 1);
        if (borrowedUnits.length > 0) {
          for (const unitChunk of chunkIds(borrowedUnits.map((u) => u.id), 150)) {
            await supabaseAdmin
              .from('item_units')
              .update({ status: returnStatus, condition: conditionAfter })
              .in('id', unitChunk);
          }
        }
        afterSnapshot = await itemService.recalculateItemStock(lending.item_id);
      } else if (returnStatus === 'available') {
        const updatedItem = await itemService.updateItemQuantity(lending.item_id, lending.quantity, 'return');
        afterSnapshot = {
          ...beforeSnapshot,
          borrowed_count: Math.max(0, beforeSnapshot.borrowed_count - lending.quantity),
          available_quantity: updatedItem.available_quantity,
        };
      }
    }

    const combinedNotes = returnData.notes
      ? `${lending.notes || ''}\n${returnData.notes}`.trim()
      : lending.notes;

    const { data: updatedLending, error } = await supabaseAdmin
      .from('lendings')
      .update({
        status: 'returned',
        actual_return_date: new Date().toISOString(),
        returned_by: userId,
        condition_before: conditionBefore,
        condition_after: conditionAfter,
        return_status: returnStatus,
        available_before: beforeSnapshot.available_quantity,
        available_after: afterSnapshot.available_quantity,
        notes: combinedNotes,
      })
      .eq('id', id)
      .select(LENDING_SELECT)
      .single();

    if (error) throw error;

    const movementAction =
      returnStatus === 'repair'
        ? 'return_repair'
        : returnStatus === 'non_functional'
          ? 'return_non_functional'
          : 'return';

    await itemService.recordStockMovement({
      tenant_id: (lending as any).tenant_id || lending.item?.tenant_id,
      item_id: lending.item_id,
      unit_id: lending.unit_id ?? null,
      lending_id: lending.id,
      action: movementAction,
      condition_before: conditionBefore,
      condition_after: conditionAfter,
      unit_status_before: 'borrowed',
      unit_status_after: returnStatus,
      before: beforeSnapshot,
      after: afterSnapshot,
      notes: returnData.notes || `Returned (${returnStatus})`,
      performed_by: userId,
    });

    // Update unified borrowing slip once ALL sibling lendings under it are returned
    try {
      if (lending.borrowing_slip_id) {
        const { count: remainingOpen } = await supabaseAdmin
          .from('lendings')
          .select('id', { count: 'exact', head: true })
          .eq('borrowing_slip_id', lending.borrowing_slip_id)
          .neq('status', 'returned');

        if (!remainingOpen || remainingOpen === 0) {
          await borrowingSlipService.markAsReturned(null, lending.borrowing_slip_id, returnData.notes);
        }
      } else {
        const slips = await borrowingSlipService.getSlipsForLending(null, id);
        for (const slip of slips || []) {
          if (slip.status !== 'returned') {
            await borrowingSlipService.markAsReturned(null, slip.id, returnData.notes);
          }
        }
      }
    } catch (slipError) {
      console.error('Error updating borrowing slip:', slipError);
    }

    return updatedLending as Lending;
  }

  async markOverdue(tenantId?: string): Promise<number> {
    const today = new Date().toISOString().split('T')[0];
    let query = supabaseAdmin
      .from('lendings')
      .select('*')
      .eq('status', 'active')
      .lt('expected_return_date', today);

    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    const { data: lendings, error } = await query;
    if (error) throw error;

    let count = 0;
    for (const lending of lendings || []) {
      let updateQuery = supabaseAdmin
        .from('lendings')
        .update({ status: 'overdue' })
        .eq('id', lending.id);

      if (tenantId) {
        updateQuery = updateQuery.eq('tenant_id', tenantId);
      }

      await updateQuery;
      count++;
    }

    return count;
  }

  async getLendingsByTrainee(traineeId: string, tenantId?: string): Promise<Lending[]> {
    const filters: Record<string, string> = { trainee_id: traineeId };
    if (tenantId) filters.tenant_id = tenantId;
    return this.getAllLendings(null, filters);
  }

  async getActiveLendings(tenantId?: string): Promise<Lending[]> {
    const filters: Record<string, string> = { status: 'active' };
    if (tenantId) filters.tenant_id = tenantId;
    return this.getAllLendings(null, filters);
  }

  async getOverdueLendings(context: TenantContext | null): Promise<Lending[]> {
    let query = supabaseAdmin
      .from('lendings')
      .select(LENDING_SELECT)
      .eq('status', 'overdue');

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    query = query.order('expected_return_date', { ascending: true });

    const { data, error } = await query;
    if (error) throw error;
    return (data || []) as Lending[];
  }
}

export const lendingService = new LendingService();
