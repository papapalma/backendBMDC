import { NextRequest, NextResponse } from 'next/server';
import { requireAuthAsync } from '@/middleware/auth';
import { successResponse } from '@/utils/responses';
import { withErrorHandler } from '@/middleware/errorHandler';
import { supabaseAdmin } from '@/lib/supabase-admin';
import { chunkIds, fetchAllRows } from '@/lib/supabasePagination';
import { aggregateInventoryMetrics } from '@/lib/inventoryMetrics';
import {
  DEFAULT_ACADEMIC_YEAR,
  countAcademicYearEnrollments,
  isValidIsoDate,
  normalizeAcademicYearConfig,
} from '@/lib/academicYear';
import { getTenantConfiguration } from '@/services/tenantConfigurationService';
import { handleOptionsRequest } from '@/middleware/cors';

// OPTIONS /api/reports/dashboard - Handle CORS preflight

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

// GET /api/reports/dashboard - Get dashboard statistics for the current tenant

export const GET = withErrorHandler(async (request: NextRequest) => {
  const authResult = await requireAuthAsync(request);
  if ('error' in authResult) return authResult.error as NextResponse;

  const tenantId = authResult.user.tenantId;
  const { searchParams } = new URL(request.url);
  const startDate = searchParams.get('startDate') || searchParams.get('start_date') || undefined;
  const endDate = searchParams.get('endDate') || searchParams.get('end_date') || undefined;
  const requestedAyStart = searchParams.get('ayStartDate') || searchParams.get('ay_start_date') || undefined;
  const requestedAyEnd = searchParams.get('ayEndDate') || searchParams.get('ay_end_date') || undefined;
  const endDateExclusive = endDate
    ? new Date(`${endDate}T00:00:00.000Z`)
    : undefined;
  if (endDateExclusive) endDateExclusive.setUTCDate(endDateExclusive.getUTCDate() + 1);

  // Fetch all required data in parallel, scoped to the current tenant

  const [trainees, periodTrainees, items, lendings, programs, enrollments, tenantConfig] = await Promise.all([
    fetchAllRows<any>(() =>
      supabaseAdmin
        .from('trainees')
        .select('id, status, enrollment_date, created_at, employment_status')
        .eq('tenant_id', tenantId)
        .is('deleted_at', null)
    ),
    fetchAllRows<any>(() => {
      let query = supabaseAdmin
        .from('trainees')
        .select('id, status, created_at')
        .eq('tenant_id', tenantId)
        .is('deleted_at', null);
      if (startDate) query = query.gte('created_at', `${startDate}T00:00:00.000Z`);
      if (endDateExclusive) query = query.lt('created_at', endDateExclusive.toISOString());
      return query;
    }),
    fetchAllRows<any>(() =>
      supabaseAdmin
        .from('items')
        .select('id, quantity, available_quantity, status')
        .eq('tenant_id', tenantId)
        .is('deleted_at', null)
    ),
    fetchAllRows<any>(() => {
      let query = supabaseAdmin
        .from('lendings')
        .select('status, expected_return_date, actual_return_date, lent_date')
        .eq('tenant_id', tenantId);
      if (startDate) query = query.gte('lent_date', startDate);
      if (endDateExclusive) query = query.lt('lent_date', endDateExclusive.toISOString().slice(0, 10));
      return query;
    }),
    fetchAllRows<any>(() =>
      supabaseAdmin
        .from('programs')
        .select('status')
        .eq('tenant_id', tenantId)
        .is('deleted_at', null)
    ),
    fetchAllRows<any>(() =>
      supabaseAdmin
        .from('enrollments')
        .select('trainee_id, status, enrollment_date, created_at')
        .eq('tenant_id', tenantId)
    ),
    getTenantConfiguration(tenantId).catch(() => null),
  ]);

  const traineeStats = {
    total: trainees.length,
    newInPeriod: periodTrainees.length,
    active: trainees.filter(t => t.status === 'active').length,
    completed: trainees.filter(t => t.status === 'completed').length,
    inactive: trainees.filter(t => t.status === 'inactive').length,
  };
  const employmentStatusCounts = trainees.reduce((counts: Record<string, number>, trainee) => {
    const status = trainee.employment_status || 'Unknown';
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, {});

  // Inventory statistics computed from item_units (matching Items page & Inventory reports)
  const itemIds = items.map((item) => item.id).filter(Boolean);
  const unitsByItem = new Map<string, Array<{ status: string }>>();
  if (itemIds.length > 0) {
    const unitChunks = await Promise.all(
      chunkIds(itemIds, 150).map((chunk) =>
        fetchAllRows<{ item_id: string; status: string }>(() =>
          supabaseAdmin
            .from('item_units')
            .select('item_id, status')
            .in('item_id', chunk)
        )
      )
    );
    for (const row of unitChunks.flat()) {
      const list = unitsByItem.get(row.item_id) || [];
      list.push({ status: row.status });
      unitsByItem.set(row.item_id, list);
    }
  }

  const inventoryTotals = aggregateInventoryMetrics(items, unitsByItem);
  const inventoryStats = {
    total: inventoryTotals.totalItems,
    totalUnits: inventoryTotals.totalQuantity,
    available: inventoryTotals.availableQuantity,
    borrowed: inventoryTotals.borrowedQuantity,
    repair: inventoryTotals.repairQuantity,
    nonFunctional: inventoryTotals.nonFunctionalQuantity,
    unserviceable: inventoryTotals.unserviceableQuantity,
    lowStock: items.filter(item => item.status === 'low_stock' || item.status === 'out_of_stock').length,
  };

  // Lending statistics (overdue includes both explicit 'overdue' status and past-due 'active' loans)
  const now = new Date();
  const isOverdueLending = (l: any) =>
    l.status === 'overdue' ||
    (l.status === 'active' && Boolean(l.expected_return_date) && new Date(l.expected_return_date) < now);

  const lendingStats = {
    total: lendings.length,
    active: lendings.filter(l => l.status === 'active' || l.status === 'overdue').length,
    overdue: lendings.filter(isOverdueLending).length,
    returned: lendings.filter(l => l.status === 'returned').length,
  };

  // Program statistics
  const programStats = {
    total: programs.length,
    ongoing: programs.filter(p => p.status === 'active').length,
    upcoming: programs.filter(p => p.status === 'upcoming').length,
    completed: programs.filter(p => p.status === 'completed').length,
  };

  // Academic Year enrollment stats (configurable in tenant settings, filterable by date range)
  const configuredAy = normalizeAcademicYearConfig(tenantConfig?.academicYear ?? DEFAULT_ACADEMIC_YEAR);
  const hasValidOverride =
    isValidIsoDate(requestedAyStart) &&
    isValidIsoDate(requestedAyEnd) &&
    requestedAyStart <= requestedAyEnd;
  const effectiveAyStart = hasValidOverride ? requestedAyStart : configuredAy.startDate;
  const effectiveAyEnd = hasValidOverride ? requestedAyEnd : configuredAy.endDate;
  const aySummary = countAcademicYearEnrollments(
    enrollments,
    trainees,
    effectiveAyStart,
    effectiveAyEnd
  );

  return successResponse({
    trainees: traineeStats,
    employmentStatusCounts,
    inventory: inventoryStats,
    lending: lendingStats,
    programs: programStats,
    academicYear: {
      label: configuredAy.label,
      configuredStartDate: configuredAy.startDate,
      configuredEndDate: configuredAy.endDate,
      startDate: effectiveAyStart,
      endDate: effectiveAyEnd,
      isCustomRange:
        effectiveAyStart !== configuredAy.startDate || effectiveAyEnd !== configuredAy.endDate,
      enrolledCount: aySummary.enrolledCount,
      activeCount: aySummary.activeCount,
      completedCount: aySummary.completedCount,
    },
  });
});
