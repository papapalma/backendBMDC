-- =============================================================================
-- Migration 023: Backfill Pre-Confirmed Admin-Added Trainee Accounts
-- =============================================================================
-- Purpose:
--   Idempotently backfill account links and verification status for previously
--   created active trainees:
--   1. Link trainees.user_id from trainee_accounts joined to active users.
--   2. Link trainees.user_id from active trainee users by normalized email.
--   3. Provision missing active trainee users (default password 'Admin123'
--      via pgcrypto bcrypt) for active completed trainees with no active users
--      row (preserving non-trainee/staff passwords), then link trainees.user_id.
--   4. Upsert missing trainee_accounts rows (respecting UNIQUE(trainee_id)
--      and UNIQUE(user_id)).
--   5. Upsert missing users_tenants rows (is_primary = true).
--   6. Mark active completed trainees as is_verified = true.
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Link trainees.user_id from trainee_accounts joined to active users
UPDATE public.trainees t
SET user_id = ta.user_id
FROM public.trainee_accounts ta
JOIN public.users u
  ON u.id = ta.user_id
 AND u.deleted_at IS NULL
WHERE t.deleted_at IS NULL
  AND t.user_id IS NULL
  AND ta.trainee_id = t.id;

-- 2. Link trainees.user_id from active users (role = 'trainee') by normalized email
UPDATE public.trainees t
SET user_id = u.id
FROM public.users u
WHERE t.deleted_at IS NULL
  AND t.user_id IS NULL
  AND t.email IS NOT NULL
  AND TRIM(t.email) <> ''
  AND u.deleted_at IS NULL
  AND u.role = 'trainee'
  AND LOWER(TRIM(u.email)) = LOWER(TRIM(t.email));

-- 3. Create missing users for active completed trainees with no active users row
--    (preserves non-trainee/staff accounts and avoids cross-tenant duplicates)
INSERT INTO public.users (email, username, password_hash, role)
SELECT DISTINCT ON (LOWER(TRIM(t.email)))
  LOWER(TRIM(t.email)) AS email,
  LEFT(
    COALESCE(
      NULLIF(
        REGEXP_REPLACE(
          LOWER(COALESCE(t.first_name, '') || COALESCE(t.last_name, '')),
          '[^a-z0-9]',
          '',
          'g'
        ),
        ''
      ),
      'trainee'
    ),
    200
  ) || '_' || LEFT(REPLACE(t.id::text, '-', ''), 12) AS username,
  crypt('Admin123', gen_salt('bf', 10)) AS password_hash,
  'trainee' AS role
FROM public.trainees t
WHERE t.deleted_at IS NULL
  AND t.user_id IS NULL
  AND t.registration_status = 'completed'
  AND t.email IS NOT NULL
  AND TRIM(t.email) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.deleted_at IS NULL
      AND LOWER(TRIM(u.email)) = LOWER(TRIM(t.email))
  )
ORDER BY LOWER(TRIM(t.email)), t.created_at ASC NULLS LAST, t.id ASC
ON CONFLICT DO NOTHING;

-- Link newly created (or existing matching) trainee users back to trainees.user_id
UPDATE public.trainees t
SET user_id = u.id
FROM public.users u
WHERE t.deleted_at IS NULL
  AND t.user_id IS NULL
  AND t.registration_status = 'completed'
  AND t.email IS NOT NULL
  AND TRIM(t.email) <> ''
  AND u.deleted_at IS NULL
  AND u.role = 'trainee'
  AND LOWER(TRIM(u.email)) = LOWER(TRIM(t.email));

-- 4. Upsert missing trainee_accounts rows (covers UNIQUE(trainee_id) and UNIQUE(user_id))
INSERT INTO public.trainee_accounts (tenant_id, trainee_id, user_id)
SELECT
  t.tenant_id,
  t.id,
  t.user_id
FROM public.trainees t
JOIN public.users u
  ON u.id = t.user_id
 AND u.deleted_at IS NULL
WHERE t.deleted_at IS NULL
  AND t.user_id IS NOT NULL
  AND t.tenant_id IS NOT NULL
ORDER BY t.created_at ASC NULLS LAST, t.id ASC
ON CONFLICT DO NOTHING;

-- 5. Upsert missing users_tenants rows (is_primary = true)
INSERT INTO public.users_tenants (user_id, tenant_id, is_primary)
SELECT DISTINCT
  t.user_id,
  t.tenant_id,
  true
FROM public.trainees t
JOIN public.users u
  ON u.id = t.user_id
 AND u.deleted_at IS NULL
WHERE t.deleted_at IS NULL
  AND t.user_id IS NOT NULL
  AND t.tenant_id IS NOT NULL
ON CONFLICT (user_id, tenant_id) DO NOTHING;

-- 6. Mark active completed trainees as verified
UPDATE public.trainees t
SET is_verified = true
WHERE t.deleted_at IS NULL
  AND t.registration_status = 'completed'
  AND t.is_verified = false;

COMMIT;
