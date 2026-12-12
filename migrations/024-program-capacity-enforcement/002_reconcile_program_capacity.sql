-- =============================================================================
-- Migration 024 / 002: One-time program capacity reconciliation & audit
--
-- 1. Mirrors canonical enrollment_limit -> legacy max_trainees wherever they
--    drifted apart (e.g., max_trainees = 55 while enrollment_limit = 24).
-- 2. Runs a read-only audit query listing any programs whose confirmed active
--    enrollment currently exceeds their capacity limit (without auto-dropping
--    trainees or silently mutating enrollment_limit).
-- 3. Includes an opt-in commented-out UPDATE snippet if an administrator
--    explicitly wants to raise enrollment_limit to match existing over-limit
--    enrollments.
-- =============================================================================

-- Step 1: Sync legacy max_trainees to canonical enrollment_limit
UPDATE programs
SET max_trainees = enrollment_limit,
    updated_at = NOW()
WHERE enrollment_limit IS NOT NULL
  AND max_trainees IS DISTINCT FROM enrollment_limit;

-- Step 2: Diagnostic report — list all currently over-capacity programs
WITH confirmed_counts AS (
  SELECT
    e.program_id,
    e.tenant_id,
    COUNT(*)::INT AS confirmed_enrollment
  FROM enrollments e
  INNER JOIN trainees t ON t.id = e.trainee_id
  WHERE e.status IN ('enrolled', 'active')
    AND t.deleted_at IS NULL
    AND COALESCE(t.registration_status, 'completed') NOT IN ('pending', 'rejected')
  GROUP BY e.program_id, e.tenant_id
)
SELECT
  p.id,
  p.tenant_id,
  p.name,
  p.status,
  p.enrollment_limit,
  p.max_trainees,
  COALESCE(c.confirmed_enrollment, 0) AS confirmed_enrollment,
  COALESCE(c.confirmed_enrollment, 0) - COALESCE(p.enrollment_limit, p.max_trainees) AS over_by
FROM programs p
LEFT JOIN confirmed_counts c
  ON c.program_id = p.id
 AND c.tenant_id = p.tenant_id
WHERE p.deleted_at IS NULL
  AND COALESCE(p.enrollment_limit, p.max_trainees) IS NOT NULL
  AND COALESCE(c.confirmed_enrollment, 0) > COALESCE(p.enrollment_limit, p.max_trainees)
ORDER BY over_by DESC, p.name ASC;

-- =============================================================================
-- Step 3 (OPT-IN ONLY — uncomment to run manually if you want to raise
-- enrollment_limit & max_trainees to accommodate already-enrolled trainees):
--
-- WITH confirmed_counts AS (
--   SELECT
--     e.program_id,
--     e.tenant_id,
--     COUNT(*)::INT AS confirmed_enrollment
--   FROM enrollments e
--   INNER JOIN trainees t ON t.id = e.trainee_id
--   WHERE e.status IN ('enrolled', 'active')
--     AND t.deleted_at IS NULL
--     AND COALESCE(t.registration_status, 'completed') NOT IN ('pending', 'rejected')
--   GROUP BY e.program_id, e.tenant_id
-- )
-- UPDATE programs p
-- SET
--   enrollment_limit = c.confirmed_enrollment,
--   max_trainees = c.confirmed_enrollment,
--   updated_at = NOW()
-- FROM confirmed_counts c
-- WHERE p.id = c.program_id
--   AND p.tenant_id = c.tenant_id
--   AND p.deleted_at IS NULL
--   AND COALESCE(p.enrollment_limit, p.max_trainees) IS NOT NULL
--   AND c.confirmed_enrollment > COALESCE(p.enrollment_limit, p.max_trainees);
-- =============================================================================
