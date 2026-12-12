export interface UnitStatusRow {
  item_id: string;
  status: string;
}

export interface ItemMetricInput {
  id: string;
  quantity?: number | null;
  stocks?: number | null;
  available_quantity?: number | null;
  borrowed_count?: number | null;
  returned_count?: number | null;
  repair_count?: number | null;
  non_functional_count?: number | null;
  status?: string | null;
}

export interface ComputedItemStockMetrics {
  stocks: number;
  borrowed: number;
  returned: number;
  available: number;
  repair: number;
  nonFunctional: number;
  unserviceable: number;
}

export interface AggregatedInventoryMetrics {
  totalItems: number;
  totalQuantity: number;
  availableQuantity: number;
  borrowedQuantity: number;
  returnedQuantity: number;
  repairQuantity: number;
  nonFunctionalQuantity: number;
  unserviceableQuantity: number;
}

/**
 * Single source of truth for per-item inventory counts.
 * When unit records exist:
 *   available = max(0, stocks - borrowed - repair - unserviceable)
 * When an item has pre-enriched counts (from itemService.getAllItems):
 *   uses borrowed_count / repair_count / non_functional_count directly so repair
 *   and unserviceable units are never miscounted as borrowed.
 */
export function computeItemMetrics(
  item: ItemMetricInput,
  units?: Array<{ status: string }>,
  returnedCount?: number
): ComputedItemStockMetrics {
  const returned = returnedCount ?? item.returned_count ?? 0;

  if (units && units.length > 0) {
    const stocks = units.length;
    let borrowed = 0;
    let repair = 0;
    let unserviceable = 0;

    for (const u of units) {
      if (u.status === 'borrowed') borrowed++;
      else if (u.status === 'repair') repair++;
      else if (u.status === 'non_functional') unserviceable++;
    }

    const available = Math.max(0, stocks - borrowed - repair - unserviceable);
    return {
      stocks,
      borrowed,
      returned,
      available,
      repair,
      nonFunctional: unserviceable,
      unserviceable,
    };
  }

  const stocks = item.stocks ?? item.quantity ?? 0;
  const repair = item.repair_count ?? 0;
  const unserviceable = item.non_functional_count ?? 0;
  const available = item.available_quantity ?? Math.max(0, stocks - repair - unserviceable);
  const borrowed =
    item.borrowed_count !== undefined && item.borrowed_count !== null
      ? item.borrowed_count
      : Math.max(0, stocks - available - repair - unserviceable);

  return {
    stocks,
    borrowed,
    returned,
    available,
    repair,
    nonFunctional: unserviceable,
    unserviceable,
  };
}

/**
 * Aggregates per-item stock metrics into tenant/report totals.
 * Guarantees Dashboard, Inventory Report, Inventory Summary, Items page, and PDF stay in parity.
 */
export function aggregateInventoryMetrics(
  items: ItemMetricInput[],
  unitsByItem?: Map<string, Array<{ status: string }>>,
  returnedByItem?: Map<string, number>
): AggregatedInventoryMetrics {
  let totalQuantity = 0;
  let availableQuantity = 0;
  let borrowedQuantity = 0;
  let returnedQuantity = 0;
  let repairQuantity = 0;
  let unserviceableQuantity = 0;

  for (const item of items) {
    const metrics = computeItemMetrics(
      item,
      unitsByItem?.get(item.id),
      returnedByItem?.get(item.id)
    );
    totalQuantity += metrics.stocks;
    availableQuantity += metrics.available;
    borrowedQuantity += metrics.borrowed;
    returnedQuantity += metrics.returned;
    repairQuantity += metrics.repair;
    unserviceableQuantity += metrics.unserviceable;
  }

  return {
    totalItems: items.length,
    totalQuantity,
    availableQuantity,
    borrowedQuantity,
    returnedQuantity,
    repairQuantity,
    nonFunctionalQuantity: unserviceableQuantity,
    unserviceableQuantity,
  };
}
