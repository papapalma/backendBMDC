import fs from 'fs';
import path from 'path';

/**
 * Schema Guardrail: `public.users` has NO `tenant_id` column in live Postgres/Supabase
 * (per Backend/migrations/005-reference/000_Normalize_full_schema.sql).
 * Tenant membership lives exclusively in `users_tenants` (plus `trainee_accounts` / `trainees`
 * for trainees). Any `.from('users')` chain selecting or filtering `tenant_id` throws
 * Postgres 42703 in production.
 */

const GUARDED_FILES = [
  'src/services/messengerService.ts',
  'src/services/pushService.ts',
  'src/app/api/auth/refresh/route.ts',
  'src/app/api/auth/login/route.ts',
  'src/app/api/auth/select-tenant/route.ts',
  'src/app/api/messages/route.ts',
  'src/app/api/messages/contacts/route.ts',
  'src/app/api/messages/stream/route.ts',
  'src/app/api/messages/stream/ticket/route.ts',
];

function findUsersTenantIdViolations(source: string): string[] {
  const violations: string[] = [];
  const fromUsersRegex = /\.from\(\s*['"]users['"]\s*\)/g;
  let match: RegExpExecArray | null;

  while ((match = fromUsersRegex.exec(source)) !== null) {
    // Inspect the chained query expression up to the terminating semicolon or 280 chars
    const start = match.index;
    const semiIdx = source.indexOf(';', start);
    const end = semiIdx > start ? Math.min(semiIdx, start + 280) : start + 280;
    const chain = source.slice(start, end);

    if (/\btenant_id\b/.test(chain)) {
      const lineNum = source.slice(0, start).split('\n').length;
      violations.push(`line ${lineNum}: ${chain.replace(/\s+/g, ' ').trim()}`);
    }
  }

  return violations;
}

describe('Schema Guardrail: zero users.tenant_id queries in Messenger, Auth & Push', () => {
  const backendRoot = path.resolve(__dirname, '..', '..', '..');

  it('flags synthetic .from("users") queries referencing tenant_id', () => {
    const badSelect = `supabaseAdmin.from('users').select('id, tenant_id').eq('id', uid);`;
    const badEq = `supabaseAdmin.from('users').select('id, role').eq('tenant_id', tid);`;
    const good = `supabaseAdmin.from('users').select('id, email, username, role, deleted_at').in('id', ids);`;

    expect(findUsersTenantIdViolations(badSelect).length).toBe(1);
    expect(findUsersTenantIdViolations(badEq).length).toBe(1);
    expect(findUsersTenantIdViolations(good)).toEqual([]);
  });

  it('verifies all guarded Messenger, Auth, and Push files never query users.tenant_id', () => {
    const allViolations: string[] = [];

    for (const relPath of GUARDED_FILES) {
      const absPath = path.join(backendRoot, relPath);
      if (!fs.existsSync(absPath)) continue;
      const content = fs.readFileSync(absPath, 'utf8');
      const hits = findUsersTenantIdViolations(content);
      for (const hit of hits) {
        allViolations.push(`${relPath} (${hit})`);
      }
    }

    expect(allViolations).toEqual([]);
  });
});
