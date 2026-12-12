import {
  validateAgainstLocations,
  validateGeofence,
  isWeakGpsForRadius,
  MIN_LOCATION_RADIUS_M,
  DEFAULT_LOCATION_RADIUS_M,
  type Geofence,
} from './index';

describe('Multi-location geofence & weak-GPS validation', () => {
  const mainCampus: Geofence = {
    id: 'loc-main',
    program_id: 'prog-1',
    schedule_id: 'sched-1',
    specific_date: null,
    name: 'Main Training Center',
    latitude: 14.676,
    longitude: 120.5363,
    radius_meters: 100,
    is_active: true,
  };

  const fieldTrip: Geofence = {
    id: 'loc-field',
    program_id: 'prog-1',
    schedule_id: 'sched-1',
    specific_date: '2026-12-04',
    name: 'Field Site',
    latitude: 14.685,
    longitude: 120.545,
    radius_meters: 50,
    is_active: true,
  };

  test('constants match spec (min 10m, default 100m)', () => {
    expect(MIN_LOCATION_RADIUS_M).toBe(10);
    expect(DEFAULT_LOCATION_RADIUS_M).toBe(100);
  });

  test('passes when standing inside a 10m radius even with typical 12m smartphone GPS accuracy', () => {
    const tightZone: Geofence = { ...mainCampus, id: 'loc-tight', radius_meters: 10 };
    const result = validateAgainstLocations(14.676, 120.5363, 12, [tightZone]);
    expect(result.valid).toBe(true);
    expect(result.reasonCode).toBe('in_range');
    expect(result.matchedLocation?.id).toBe('loc-tight');
  });

  test('passes if within ANY allowed location (schedule default OR date-specific addition)', () => {
    const atFieldSite = validateAgainstLocations(14.685, 120.545, 15, [mainCampus, fieldTrip]);
    expect(atFieldSite.valid).toBe(true);
    expect(atFieldSite.matchedLocation?.id).toBe('loc-field');
  });

  test('classifies out-of-range with degraded GPS accuracy as weak_gps instead of flat rejection', () => {
    // ~150m away from mainCampus (100m radius), with 250m accuracy (> 2x radius)
    const result = validateAgainstLocations(14.67735, 120.5363, 250, [mainCampus]);
    expect(result.valid).toBe(false);
    expect(result.reasonCode).toBe('weak_gps');
    expect(result.reason).toMatch(/Weak GPS signal/i);
  });

  test('classifies out-of-range with reliable GPS accuracy as out_of_range', () => {
    // ~300m away from mainCampus with 15m accuracy
    const result = validateAgainstLocations(14.6787, 120.5363, 15, [mainCampus]);
    expect(result.valid).toBe(false);
    expect(result.reasonCode).toBe('out_of_range');
    expect(result.nearestLocation?.id).toBe('loc-main');
    expect(result.nearestDistanceM).toBeGreaterThan(200);
  });

  test('returns no_locations when no active locations exist', () => {
    const result = validateAgainstLocations(14.676, 120.5363, 10, [
      { ...mainCampus, is_active: false },
    ]);
    expect(result.valid).toBe(false);
    expect(result.reasonCode).toBe('no_locations');
  });

  test('isWeakGpsForRadius respects 2x radius and 100m cap', () => {
    expect(isWeakGpsForRadius(25, 10)).toBe(true);
    expect(isWeakGpsForRadius(18, 10)).toBe(false);
    expect(isWeakGpsForRadius(120, 200)).toBe(true);
    expect(isWeakGpsForRadius(50, 100)).toBe(false);
  });

  test('legacy validateGeofence delegates cleanly and accepts 10m center hit', () => {
    const tightZone: Geofence = { ...mainCampus, radius_meters: 10 };
    expect(validateGeofence(14.676, 120.5363, 15, tightZone).valid).toBe(true);
  });
});
