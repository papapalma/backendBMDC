-- =============================================================================
-- Migration 024 / 001: Enforce enrollment_limit atomically at the DB level
--
-- Fixes two structural gaps in 026_fix_enrollment_constraints.sql:
--   1. enforce_enrollment_constraints() previously checked legacy max_trainees
--      instead of COALESCE(enrollment_limit, max_trainees), did not lock the
--      parent program row FOR UPDATE, did not exclude pending/rejected/deleted
--      trainees from the confirmed count, and ran even on non-active status
--      updates (which would block dropping/completing trainees on already
--      over-capacity programs).
--   2. Approving a pending registration mutates trainees.registration_status
--      ('pending' -> 'approved' -> 'completed') without touching enrollments,
--      so an enrollments-only trigger never fired on registration approval.
--
-- Idempotent: safe to re-run.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION enforce_enrollment_constraints()
RETURNS TRIGGER AS $$
DECLARE
  duplicate_count INT;
  current_program_capacity INT;
  current_enrollment_count INT;
  is_activating BOOLEAN;
BEGIN
  -- 1. Completion date validation (always applies)
  IF NEW.completion_date IS NOT NULL AND NEW.completion_date < NEW.enrollment_date THEN
    RAISE EXCEPTION 'Completion date must be after enrollment date';
  END IF;

  -- Only check duplicates & capacity when inserting an active/enrolled row or
  -- transitioning a non-active enrollment into active/enrolled (or moving programs).
  -- Updates to 'dropped', 'failed', 'completed', or non-status metadata updates
  -- on already-active enrollments are never blocked even on over-capacity programs.
  is_activating :=
    NEW.status IN ('enrolled', 'active')
    AND (
      TG_OP = 'INSERT'
      OR OLD.status NOT IN ('enrolled', 'active')
      OR OLD.program_id IS DISTINCT FROM NEW.program_id
    );

  IF NOT is_activating THEN
    RETURN NEW;
  END IF;

  -- 2. Prevent duplicate active enrollments for the same (trainee, program, tenant)
  SELECT COUNT(*) INTO duplicate_count
  FROM enrollments
  WHERE trainee_id = NEW.trainee_id
    AND program_id = NEW.program_id
    AND tenant_id = NEW.tenant_id
    AND id != COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000')
    AND status IN ('enrolled', 'active');

  IF duplicate_count > 0 THEN
    RAISE EXCEPTION 'Trainee is already enrolled in this program';
  END IF;

  -- 3. Lock the parent program row atomically and read canonical capacity
  SELECT COALESCE(enrollment_limit, max_trainees) INTO current_program_capacity
  FROM programs
  WHERE id = NEW.program_id
    AND tenant_id = NEW.tenant_id
    AND deleted_at IS NULL
  FOR UPDATE;

  IF current_program_capacity IS NOT NULL AND current_program_capacity > 0 THEN
    -- Count only confirmed (non-deleted, non-pending, non-rejected) active enrollments
    SELECT COUNT(*) INTO current_enrollment_count
    FROM enrollments e
    INNER JOIN trainees t ON t.id = e.trainee_id
    WHERE e.program_id = NEW.program_id
      AND e.tenant_id = NEW.tenant_id
      AND e.status IN ('enrolled', 'active')
      AND e.id != COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000')
      AND t.deleted_at IS NULL
      AND COALESCE(t.registration_status, 'completed') NOT IN ('pending', 'rejected');

    IF current_enrollment_count >= current_program_capacity THEN
      RAISE EXCEPTION 'Program has reached maximum capacity (%/% trainees enrolled)',
        current_enrollment_count, current_program_capacity;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Ensure the enrollments trigger exists and uses the updated function
DROP TRIGGER IF EXISTS trigger_enforce_enrollment_constraints ON enrollments;
CREATE TRIGGER trigger_enforce_enrollment_constraints
  BEFORE INSERT OR UPDATE ON enrollments
  FOR EACH ROW
  EXECUTE FUNCTION enforce_enrollment_constraints();

-- Companion trigger: enforce program capacity atomically when approving a pending registration
CREATE OR REPLACE FUNCTION enforce_registration_approval_capacity()
RETURNS TRIGGER AS $$
DECLARE
  enr RECORD;
  current_program_capacity INT;
  current_enrollment_count INT;
BEGIN
  IF OLD.registration_status = 'pending'
     AND NEW.registration_status IN ('approved', 'completed') THEN
    FOR enr IN
      SELECT e.program_id, e.tenant_id
      FROM enrollments e
      WHERE e.trainee_id = NEW.id
        AND e.status IN ('enrolled', 'active')
      ORDER BY e.program_id
    LOOP
      SELECT COALESCE(enrollment_limit, max_trainees) INTO current_program_capacity
      FROM programs
      WHERE id = enr.program_id
        AND tenant_id = enr.tenant_id
        AND deleted_at IS NULL
      FOR UPDATE;

      IF current_program_capacity IS NOT NULL AND current_program_capacity > 0 THEN
        SELECT COUNT(*) INTO current_enrollment_count
        FROM enrollments e
        INNER JOIN trainees t ON t.id = e.trainee_id
        WHERE e.program_id = enr.program_id
          AND e.tenant_id = enr.tenant_id
          AND e.status IN ('enrolled', 'active')
          AND e.trainee_id != NEW.id
          AND t.deleted_at IS NULL
          AND COALESCE(t.registration_status, 'completed') NOT IN ('pending', 'rejected');

        IF current_enrollment_count >= current_program_capacity THEN
          RAISE EXCEPTION 'Program has reached maximum capacity (%/% trainees enrolled)',
            current_enrollment_count, current_program_capacity;
        END IF;
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_enforce_registration_approval_capacity ON trainees;
CREATE TRIGGER trigger_enforce_registration_approval_capacity
  BEFORE UPDATE OF registration_status ON trainees
  FOR EACH ROW
  EXECUTE FUNCTION enforce_registration_approval_capacity();

COMMIT;
