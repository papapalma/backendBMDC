import { createClient } from '@supabase/supabase-js';
import {
  CAPSTONE_SEED_TABLE_FILTERS,
  CAPSTONE_SEED_UUID_MAX,
  CAPSTONE_SEED_UUID_MIN,
  isCapstoneSeedExcluded,
  wrapSupabaseClientWithSeedFilter,
} from './supabase-admin';

describe('supabaseAdmin capstone seed filter', () => {
  const originalFlag = process.env.EXCLUDE_CAPSTONE_SEED_DATA;

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.EXCLUDE_CAPSTONE_SEED_DATA;
    } else {
      process.env.EXCLUDE_CAPSTONE_SEED_DATA = originalFlag;
    }
  });

  function makeWrappedClient() {
    return wrapSupabaseClientWithSeedFilter(
      createClient('https://example.supabase.co', 'test-service-key', {
        auth: { autoRefreshToken: false, persistSession: false },
      })
    );
  }

  it('defaults to disabled when EXCLUDE_CAPSTONE_SEED_DATA is unset or false', () => {
    delete process.env.EXCLUDE_CAPSTONE_SEED_DATA;
    expect(isCapstoneSeedExcluded()).toBe(false);

    const client = makeWrappedClient();
    const query: any = client.from('programs').select('id,name');
    expect(query.url.searchParams.getAll('or')).toEqual([]);

    process.env.EXCLUDE_CAPSTONE_SEED_DATA = 'false';
    expect(isCapstoneSeedExcluded()).toBe(false);
    const queryFalse: any = client.from('programs').select('id,name');
    expect(queryFalse.url.searchParams.getAll('or')).toEqual([]);
  });

  it('appends seed-exclusion filter on SELECT for seeded tables when enabled', () => {
    process.env.EXCLUDE_CAPSTONE_SEED_DATA = 'true';
    const client = makeWrappedClient();

    const query: any = client.from('programs').select('id,name', { count: 'exact' });
    expect(query.url.searchParams.getAll('or')).toEqual([
      `(id.lt.${CAPSTONE_SEED_UUID_MIN},id.gt.${CAPSTONE_SEED_UUID_MAX})`,
    ]);
  });

  it('preserves caller .or(...) filters alongside seed exclusion', () => {
    process.env.EXCLUDE_CAPSTONE_SEED_DATA = 'true';
    const client = makeWrappedClient();

    const query: any = client
      .from('programs')
      .select('id,name')
      .or('name.ilike.%Heavy%,name.ilike.%Organic%');

    expect(query.url.searchParams.getAll('or')).toEqual([
      `(id.lt.${CAPSTONE_SEED_UUID_MIN},id.gt.${CAPSTONE_SEED_UUID_MAX})`,
      '(name.ilike.%Heavy%,name.ilike.%Organic%)',
    ]);
  });

  it('applies NULL-safe exclusion for nullable FK columns (e.g. conversations, trainees, audit_logs)', () => {
    process.env.EXCLUDE_CAPSTONE_SEED_DATA = 'true';
    const client = makeWrappedClient();

    const convQuery: any = client.from('conversations').select('id,program_id');
    expect(convQuery.url.searchParams.getAll('or')).toEqual([
      `(id.lt.${CAPSTONE_SEED_UUID_MIN},id.gt.${CAPSTONE_SEED_UUID_MAX})`,
      `(program_id.is.null,program_id.lt.${CAPSTONE_SEED_UUID_MIN},program_id.gt.${CAPSTONE_SEED_UUID_MAX})`,
    ]);

    const utQuery: any = client.from('users_tenants').select('user_id,tenant_id');
    expect(utQuery.url.searchParams.getAll('or')).toEqual([
      `(user_id.is.null,user_id.lt.${CAPSTONE_SEED_UUID_MIN},user_id.gt.${CAPSTONE_SEED_UUID_MAX})`,
    ]);
  });

  it('does not touch non-seeded tables or write operations (.insert/.update/.delete)', () => {
    process.env.EXCLUDE_CAPSTONE_SEED_DATA = 'true';
    const client = makeWrappedClient();

    const tenantQuery: any = client.from('tenants').select('*');
    expect(tenantQuery.url.searchParams.getAll('or')).toEqual([]);

    const insertQuery: any = client.from('programs').insert({ name: 'Test' }).select();
    expect(insertQuery.url.searchParams.getAll('or')).toEqual([]);

    const updateQuery: any = client.from('programs').update({ name: 'Updated' }).eq('id', '1').select();
    expect(updateQuery.url.searchParams.getAll('or')).toEqual([]);

    const deleteQuery: any = client.from('programs').delete().eq('id', '1').select();
    expect(deleteQuery.url.searchParams.getAll('or')).toEqual([]);
  });

  it('covers all 32 seeded, join, and trigger-populated tables', () => {
    expect(Object.keys(CAPSTONE_SEED_TABLE_FILTERS)).toHaveLength(32);
    expect(CAPSTONE_SEED_TABLE_FILTERS.attendance).toEqual(['id', 'trainee_id', 'session_id']);
    expect(CAPSTONE_SEED_TABLE_FILTERS.enrollments).toEqual(['id', 'trainee_id', 'program_id']);
    expect(CAPSTONE_SEED_TABLE_FILTERS.item_units).toEqual(['id', 'item_id']);
    expect(CAPSTONE_SEED_TABLE_FILTERS.borrowing_slips).toEqual(['id', 'lending_id', 'item_id']);
    expect(CAPSTONE_SEED_TABLE_FILTERS.inventory_stock_movements).toEqual([
      'id',
      'item_id',
      'unit_id',
      'lending_id',
    ]);
    expect(CAPSTONE_SEED_TABLE_FILTERS.conversation_participants).toEqual([
      'conversation_id',
      'user_id',
    ]);
    expect(CAPSTONE_SEED_TABLE_FILTERS.attendance_exceptions).toEqual([
      'program_id',
      'trainee_id',
    ]);
  });
});
