import { createClient } from '@supabase/supabase-js';
import { getUTCNow } from '@/lib/timezone';
import { instrumentedFetch } from '@/lib/connectionPool';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const createMissingProxy = (name: string) =>
  new Proxy(
    {},
    {
      get() {
        throw new Error(`${name} not configured. Set required environment variables.`);
      },
      apply() {
        throw new Error(`${name} not configured. Set required environment variables.`);
      },
    }
  );

// Configure WebSocket for Node.js environments (including tests)
let transportConfig = {};
if (typeof WebSocket === 'undefined') {
  try {
    const ws = require('ws');
    transportConfig = { realtime: { transport: ws } };
  } catch (e) {
    // ws not available, will use default behavior
  }
}

export const CAPSTONE_SEED_UUID_MIN = 'c0de2026-0928-4000-8000-000000000000';
export const CAPSTONE_SEED_UUID_MAX = 'c0de2026-0928-4fff-8fff-ffffffffffff';

/**
 * Tables seeded by Backend/scripts/seed-capstone-data.js (plus join and
 * trigger-populated tables referencing seeded rows). Non-PK columns are
 * filtered NULL-safely so rows with NULL foreign keys (e.g. direct messages
 * with program_id IS NULL or trainees with user_id IS NULL) are preserved.
 */
export const CAPSTONE_SEED_TABLE_FILTERS: Readonly<Record<string, readonly string[]>> = {
  users: ['id'],
  users_tenants: ['user_id'],
  programs: ['id'],
  instructors: ['id'],
  program_instructors: ['id', 'program_id', 'instructor_id'],
  attendance_schedules: ['id', 'program_id'],
  program_sessions: ['id', 'program_id'],
  // Keep tenant-wide global holidays/non-attendance dates (program_id IS NULL, trainee_id IS NULL)
  // active when EXCLUDE_CAPSTONE_SEED_DATA=true; exclude only seeded program/trainee exceptions.
  attendance_exceptions: ['program_id', 'trainee_id'],
  trainees: ['id', 'user_id'],
  trainee_accounts: ['id', 'trainee_id', 'user_id'],
  pending_registration_passwords: ['id', 'trainee_id'],
  pending_registration_usernames: ['id', 'trainee_id'],
  enrollments: ['id', 'trainee_id', 'program_id'],
  attendance: ['id', 'trainee_id', 'session_id'],
  certificates: ['id', 'enrollment_id'],
  trainee_status_records: ['id', 'trainee_id', 'enrollment_id'],
  trainee_remarks: ['id', 'trainee_id'],
  enrollment_requirements: ['id', 'enrollment_id'],
  training_requirement_files: ['id', 'trainee_id'],
  items: ['id'],
  item_units: ['id', 'item_id'],
  lendings: ['id', 'item_id', 'trainee_id'],
  borrowing_slips: ['id', 'lending_id', 'item_id'],
  inventory_stock_movements: ['id', 'item_id', 'unit_id', 'lending_id'],
  announcements: ['id'],
  conversations: ['id', 'program_id'],
  conversation_participants: ['conversation_id', 'user_id'],
  messages: ['id', 'conversation_id', 'sender_id'],
  extension_requests: ['id'],
  activity_logs: ['id', 'user_id', 'entity_id'],
  audit_logs: ['id', 'user_id', 'entity_id'],
  trainee_notification_preferences: ['id', 'trainee_id'],
};

export function isCapstoneSeedExcluded(): boolean {
  return process.env.EXCLUDE_CAPSTONE_SEED_DATA === 'true';
}

function buildSeedExclusionOrClause(column: string): string {
  const bounds = `${column}.lt.${CAPSTONE_SEED_UUID_MIN},${column}.gt.${CAPSTONE_SEED_UUID_MAX}`;
  return column === 'id' ? bounds : `${column}.is.null,${bounds}`;
}

export function wrapSupabaseClientWithSeedFilter<T extends { from: (relation: string) => any }>(
  client: T
): T {
  const rawFrom = client.from.bind(client);

  client.from = ((relation: string) => {
    const builder = rawFrom(relation);
    if (!isCapstoneSeedExcluded()) {
      return builder;
    }

    const columns = CAPSTONE_SEED_TABLE_FILTERS[relation];
    if (!columns || !builder || typeof builder.select !== 'function') {
      return builder;
    }

    // Intercept only top-level SELECT reads; leave insert/update/upsert/delete untouched.
    const rawSelect = builder.select.bind(builder);
    builder.select = (...args: any[]) => {
      let query = rawSelect(...args);
      if (query && typeof query.or === 'function') {
        for (const column of columns) {
          query = query.or(buildSeedExclusionOrClause(column));
        }
      }
      return query;
    };

    return builder;
  }) as T['from'];

  return client;
}

export const supabaseAdmin =
  supabaseUrl && supabaseServiceKey
    ? wrapSupabaseClientWithSeedFilter(
        createClient(supabaseUrl, supabaseServiceKey, {
          auth: {
            autoRefreshToken: false,
            persistSession: false,
          },
          global: {
            fetch: instrumentedFetch,
          },
          ...transportConfig,
        })
      )
    : (createMissingProxy('Supabase admin client') as any);

/**
 * Admin functions that bypass Row Level Security
 * Use these only when necessary and with proper authorization
 */

export const adminOperations = {
  /**
   * Create a new user with custom role
   */
  async createUser(userData: {
    email: string;
    username: string;
    password_hash: string;
    role: 'super_admin' | 'local_admin' | 'staff_training_coordinator' | 'staff_inventory_manager' | 'trainee';
  }) {
    const { data, error } = await supabaseAdmin
      .from('users')
      .insert(userData)
      .select()
      .single();
    
    if (error) throw error;
    return data;
  },

  /**
   * Update user role (admin only)
   */
  async updateUserRole(userId: string, role: 'super_admin' | 'local_admin' | 'staff_training_coordinator' | 'staff_inventory_manager' | 'trainee') {
    const { data, error } = await supabaseAdmin
      .from('users')
      .update({ role })
      .eq('id', userId)
      .select()
      .single();
    
    if (error) throw error;
    return data;
  },

  /**
   * Delete user (admin only)
   */
  async deleteUser(userId: string) {
    const { error } = await supabaseAdmin
      .from('users')
      .delete()
      .eq('id', userId);
    
    if (error) throw error;
  },

  /**
   * Get all users (admin only)
   */
  async getAllUsers() {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id, email, username, role, created_at, updated_at')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    return data;
  },

  /**
   * Bulk delete activity logs older than specified days
   */
  async cleanupOldLogs(daysOld: number = 90) {
    const cutoffDate = new Date(getUTCNow().getTime());
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);
    
    const { error } = await supabaseAdmin
      .from('activity_logs')
      .delete()
      .lt('created_at', cutoffDate.toISOString());
    
    if (error) throw error;
  },

  /**
   * Force update item quantities (inventory adjustment)
   */
  async adjustInventory(itemId: string, newQuantity: number, newAvailableQuantity: number) {
    const { data, error } = await supabaseAdmin
      .from('items')
      .update({
        quantity: newQuantity,
        available_quantity: newAvailableQuantity,
      })
      .eq('id', itemId)
      .select()
      .single();
    
    if (error) throw error;
    return data;
  },

  /**
   * Get database statistics
   */
  async getDatabaseStats() {
    const [users, items, programs, trainees, lendings, anomalies, logs] = await Promise.all([
      supabaseAdmin.from('users').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('items').select('id', { count: 'exact', head: true }).is('deleted_at', null),
      supabaseAdmin.from('programs').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('trainees').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('lendings').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('anomalies').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('activity_logs').select('id', { count: 'exact', head: true }),
    ]);

    return {
      users: users.count || 0,
      items: items.count || 0,
      programs: programs.count || 0,
      trainees: trainees.count || 0,
      lendings: lendings.count || 0,
      anomalies: anomalies.count || 0,
      activityLogs: logs.count || 0,
    };
  },
};

export default supabaseAdmin;
