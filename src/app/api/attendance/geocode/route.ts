/**
 * GET /api/attendance/geocode?q=<query>
 * Free OpenStreetMap Nominatim forward-geocoding proxy for the admin location picker.
 * Sets a polite User-Agent per OSM Nominatim usage policy and rate-limits requests.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireTenantContext } from '@/middleware/tenantContext';
import { withErrorHandler } from '@/middleware/errorHandler';
import { handleOptionsRequest } from '@/middleware/cors';
import { checkRateLimit } from '@/utils/rateLimit';
import { successResponse, errorResponse, forbiddenResponse } from '@/utils/responses';

const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'BMDC-Training-Attendance/1.0 (+https://bmdc.site)';

export async function OPTIONS(request: NextRequest) {
  return handleOptionsRequest(request);
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const ctxResult = requireTenantContext(request);
  if (ctxResult.error) return ctxResult.error as NextResponse;

  const { tenantId, userId, role } = ctxResult.context;
  if (!['local_admin', 'staff_training_coordinator', 'super_admin'].includes(role)) {
    return forbiddenResponse('Insufficient permissions');
  }

  const rlResponse = checkRateLimit(`geocode:${tenantId}:${userId}`, {
    limit: 30,
    windowMs: 60 * 1000,
  });
  if (rlResponse) return rlResponse;

  const { searchParams } = new URL(request.url);
  const query = (searchParams.get('q') || '').trim();
  if (query.length < 2) {
    return errorResponse('Search query must be at least 2 characters');
  }

  const url = `${NOMINATIM_SEARCH_URL}?format=jsonv2&limit=5&addressdetails=1&q=${encodeURIComponent(query)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
        'Accept-Language': 'en',
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      return successResponse([]);
    }

    const raw = (await res.json()) as Array<{
      place_id: number;
      display_name: string;
      name?: string;
      lat: string;
      lon: string;
    }>;

    const results = (raw ?? [])
      .map((item) => ({
        id: String(item.place_id),
        name: item.name || item.display_name.split(',')[0].trim(),
        display_name: item.display_name,
        latitude: Number(item.lat),
        longitude: Number(item.lon),
      }))
      .filter((r) => Number.isFinite(r.latitude) && Number.isFinite(r.longitude));

    return successResponse(results);
  } catch {
    return successResponse([]);
  } finally {
    clearTimeout(timeout);
  }
});
