import { supabaseAdmin } from '@/lib/supabase-admin';
import { fetchAllRows } from '@/lib/supabasePagination';
import { TenantContext } from '@/middleware/tenantContext';
import { getUTCNow } from '@/lib/timezone';
import { BorrowingSlip, BorrowingSlipItemSummary, Lending } from '@/types';

export type { BorrowingSlip, BorrowingSlipItemSummary };

export interface CreateBorrowingSlipInput {
  lending_id?: string | null;
  item_id?: string | null;
  borrower_name: string;
  item_name: string;
  due_date: string; // ISO date string (YYYY-MM-DD)
  quantity?: number;
  item_description?: string;
  borrower_contact?: string;
  borrower_address?: string;
  borrower_id_photo_path?: string;
  co_borrower_name?: string;
  co_borrower_address?: string;
  co_borrower_contact?: string;
  contact_person?: string;
  contact_person_number?: string;
  items_summary?: BorrowingSlipItemSummary[];
  notes?: string;
}

export class BorrowingSlipService {
  /**
   * Generate a unique slip number based on date and sequence
   * Format: SLIP-YYYYMMDD-XXXX
   */
  private async generateSlipNumber(tenantId: string): Promise<string> {
    const now = getUTCNow();
    const today = now.toISOString().split('T')[0].replace(/-/g, '');
    const prefix = `SLIP-${today}-`;

    const { data, error } = await supabaseAdmin
      .from('borrowing_slips')
      .select('slip_number')
      .eq('tenant_id', tenantId)
      .like('slip_number', `${prefix}%`)
      .order('slip_number', { ascending: false })
      .limit(1);

    if (error) throw error;

    const latest = (data?.[0] as { slip_number?: string } | undefined)?.slip_number;
    const lastSeq = latest ? parseInt(latest.slice(prefix.length), 10) || 0 : 0;
    const sequence = String(lastSeq + 1).padStart(4, '0');
    return `${prefix}${sequence}`;
  }

  /**
   * Create a new borrowing slip (supports both single-item and unified multi-unit checkout)
   */
  async createBorrowingSlip(
    slipData: CreateBorrowingSlipInput,
    userId: string,
    tenantId: string
  ): Promise<BorrowingSlip> {
    const slipNumber = await this.generateSlipNumber(tenantId);
    const borrowingDate = getUTCNow().toISOString().split('T')[0];

    const newSlip: Record<string, unknown> = {
      tenant_id: tenantId,
      lending_id: slipData.lending_id ?? null,
      item_id: slipData.item_id ?? null,
      borrower_name: slipData.borrower_name,
      item_name: slipData.item_name,
      borrowing_date: borrowingDate,
      due_date: slipData.due_date.includes('T') ? slipData.due_date.split('T')[0] : slipData.due_date,
      quantity: slipData.quantity || 1,
      item_description: slipData.item_description ?? null,
      borrower_contact: slipData.borrower_contact ?? null,
      borrower_address: slipData.borrower_address ?? null,
      borrower_id_photo_path: slipData.borrower_id_photo_path ?? null,
      co_borrower_name: slipData.co_borrower_name ?? null,
      co_borrower_address: slipData.co_borrower_address ?? null,
      co_borrower_contact: slipData.co_borrower_contact ?? null,
      ...(slipData.contact_person ? { contact_person: slipData.contact_person } : {}),
      ...(slipData.contact_person_number ? { contact_person_number: slipData.contact_person_number } : {}),
      items_summary: slipData.items_summary ?? [],
      notes: slipData.notes ?? null,
      slip_number: slipNumber,
      status: 'active',
      created_by: userId,
    };

    let { data: slip, error } = await supabaseAdmin
      .from('borrowing_slips')
      .insert(newSlip)
      .select('*')
      .single();

    // Graceful fallback if migration 025 (contact_person columns) has not been applied yet
    if (
      error &&
      (error.code === '42703' || error.code === 'PGRST204') &&
      /contact_person/i.test(error.message || '')
    ) {
      const { contact_person: _cp, contact_person_number: _cpn, ...fallbackSlip } = newSlip;
      const retry = await supabaseAdmin
        .from('borrowing_slips')
        .insert(fallbackSlip)
        .select('*')
        .single();
      slip = retry.data;
      error = retry.error;
    }

    if (error) throw error;
    return slip as BorrowingSlip;
  }

  /**
   * Retrieve a borrowing slip by ID along with all linked per-unit lendings
   */
  async getBorrowingSlipById(
    context: TenantContext | null,
    id: string
  ): Promise<BorrowingSlip | null> {
    let query = supabaseAdmin
      .from('borrowing_slips')
      .select('*')
      .eq('id', id);

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    const { data, error } = await query.single();

    if (error) {
      if (error.code === 'PGRST116') return null;
      throw error;
    }

    const slip = data as BorrowingSlip;

    // Fetch all lendings linked to this unified slip
    const { data: linkedLendings } = await supabaseAdmin
      .from('lendings')
      .select(`
        *,
        item:items(id, name, category, location, description),
        unit:item_units(id, unit_code, qr_code, status, condition)
      `)
      .eq('borrowing_slip_id', slip.id)
      .order('created_at', { ascending: true });

    if (Array.isArray(linkedLendings) && linkedLendings.length > 0) {
      slip.lendings = linkedLendings as Lending[];
    }

    return slip;
  }

  async getBorrowingSlipByNumber(
    context: TenantContext | null,
    slipNumber: string
  ): Promise<BorrowingSlip | null> {
    let query = supabaseAdmin
      .from('borrowing_slips')
      .select('*')
      .eq('slip_number', slipNumber);

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    const { data, error } = await query.single();

    if (error) {
      if (error.code === 'PGRST116') return null;
      throw error;
    }
    return data as BorrowingSlip;
  }

  async getAllBorrowingSlips(
    context: TenantContext | null,
    filters?: {
      status?: string;
      borrower_name?: string;
      start_date?: string;
      end_date?: string;
      item_id?: string;
      lending_id?: string;
    }
  ): Promise<BorrowingSlip[]> {
    let query = supabaseAdmin.from('borrowing_slips').select('*');

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }
    if (filters?.status) query = query.eq('status', filters.status);
    if (filters?.borrower_name) query = query.ilike('borrower_name', `%${filters.borrower_name}%`);
    if (filters?.item_id) query = query.eq('item_id', filters.item_id);
    if (filters?.lending_id) query = query.eq('lending_id', filters.lending_id);
    if (filters?.start_date) query = query.gte('borrowing_date', filters.start_date);
    if (filters?.end_date) query = query.lte('borrowing_date', filters.end_date);

    query = query.order('borrowing_date', { ascending: false });

    const { data, error } = await query;

    if (error) throw error;
    return (data || []) as BorrowingSlip[];
  }

  async getActiveBorrowingSlips(context: TenantContext | null): Promise<BorrowingSlip[]> {
    return this.getAllBorrowingSlips(context, { status: 'active' });
  }

  async getOverdueBorrowingSlips(context: TenantContext | null): Promise<BorrowingSlip[]> {
    const today = getUTCNow().toISOString().split('T')[0];

    let query = supabaseAdmin
      .from('borrowing_slips')
      .select('*')
      .eq('status', 'active')
      .lt('due_date', today);

    if (context && !context.isSuperAdmin) {
      query = query.eq('tenant_id', context.tenantId);
    }

    query = query.order('due_date', { ascending: true });

    const { data, error } = await query;
    if (error) throw error;
    return (data || []) as BorrowingSlip[];
  }

  async getSlipsForLending(context: TenantContext | null, lendingId: string): Promise<BorrowingSlip[]> {
    return this.getAllBorrowingSlips(context, { lending_id: lendingId });
  }

  async markAsReturned(
    context: TenantContext | null,
    id: string,
    notes?: string
  ): Promise<BorrowingSlip> {
    const slip = await this.getBorrowingSlipById(context, id);
    if (!slip) {
      throw new Error('Borrowing slip not found');
    }

    if (slip.status === 'returned') {
      return slip;
    }

    const updateData = {
      status: 'returned',
      returned_at: getUTCNow().toISOString(),
      ...(notes && { notes: slip.notes ? `${slip.notes}\n${notes}` : notes }),
    };

    const { data: updated, error } = await supabaseAdmin
      .from('borrowing_slips')
      .update(updateData)
      .eq('id', id)
      .select('*')
      .single();

    if (error) throw error;
    return updated as BorrowingSlip;
  }

  async updateOverdueStatus(tenantId?: string): Promise<number> {
    const today = getUTCNow().toISOString().split('T')[0];

    let query = supabaseAdmin
      .from('borrowing_slips')
      .select('*')
      .eq('status', 'active')
      .lt('due_date', today);

    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    const { data: slips, error } = await query;
    if (error) throw error;

    let count = 0;
    for (const slip of slips || []) {
      let updateQuery = supabaseAdmin
        .from('borrowing_slips')
        .update({ status: 'overdue' })
        .eq('id', slip.id);

      if (tenantId) updateQuery = updateQuery.eq('tenant_id', tenantId);

      await updateQuery;
      count++;
    }

    return count;
  }

  async getBorrowingSlipStats(context: TenantContext | null): Promise<{
    total: number;
    active: number;
    returned: number;
    overdue: number;
    dueToday: number;
  }> {
    const today = getUTCNow().toISOString().split('T')[0];

    const allSlips = await fetchAllRows<BorrowingSlip>(() => {
      let baseQuery = supabaseAdmin.from('borrowing_slips').select('*');
      if (context && !context.isSuperAdmin) {
        baseQuery = baseQuery.eq('tenant_id', context.tenantId);
      }
      return baseQuery;
    });

    const isOverdue = (s: BorrowingSlip) =>
      s.status === 'overdue' || (s.status === 'active' && Boolean(s.due_date) && s.due_date < today);

    const total = allSlips.length;
    const overdue = allSlips.filter(isOverdue).length;
    const active = allSlips.filter((s) => s.status === 'active' && !isOverdue(s)).length;
    const returned = allSlips.filter((s) => s.status === 'returned').length;
    const dueToday = allSlips.filter((s) => s.status === 'active' && s.due_date === today).length;

    return { total, active, returned, overdue, dueToday };
  }

  async deleteBorrowingSlip(context: TenantContext | null, id: string): Promise<void> {
    const slip = await this.getBorrowingSlipById(context, id);
    if (!slip) {
      throw new Error('Borrowing slip not found');
    }

    let deleteQuery = supabaseAdmin.from('borrowing_slips').delete().eq('id', id);
    if (context && !context.isSuperAdmin) {
      deleteQuery = deleteQuery.eq('tenant_id', context.tenantId);
    }

    const { error } = await deleteQuery;
    if (error) throw error;
  }
}

export const borrowingSlipService = new BorrowingSlipService();
