-- Migration 022: Multi-Location Geofencing for Attendance Schedules & Date-Specific Locations
-- Self-contained & idempotent: creates public.program_geofences if missing, updates constraints,
-- ensures attendance.geofence_id exists, grants PostgREST/service_role access, and reloads
-- Supabase's PostgREST schema cache automatically.

BEGIN;

-- 1. Create public.program_geofences if it does not exist yet
CREATE TABLE IF NOT EXISTS public.program_geofences (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  program_id      UUID          NOT NULL REFERENCES public.programs(id) ON DELETE CASCADE,
  schedule_id     UUID          NULL REFERENCES public.attendance_schedules(id) ON DELETE CASCADE,
  specific_date   DATE          NULL,
  name            VARCHAR(255)  NOT NULL DEFAULT 'Training Center',
  latitude        DECIMAL(10,8) NOT NULL,
  longitude       DECIMAL(11,8) NOT NULL,
  radius_meters   INTEGER       NOT NULL DEFAULT 100,
  is_active       BOOLEAN       NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- 2. Drop legacy single-geofence-per-program unique constraint (if pre-existing)
ALTER TABLE public.program_geofences
  DROP CONSTRAINT IF EXISTS program_geofences_tenant_id_program_id_key;

-- 3. Add schedule_id and specific_date columns (if table pre-existed without them)
ALTER TABLE public.program_geofences
  ADD COLUMN IF NOT EXISTS schedule_id UUID NULL REFERENCES public.attendance_schedules(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS specific_date DATE NULL;

-- 4. Ensure any existing rows meet the >= 10m minimum before adding CHECK constraint
UPDATE public.program_geofences
SET radius_meters = 10
WHERE radius_meters < 10;

ALTER TABLE public.program_geofences
  DROP CONSTRAINT IF EXISTS chk_program_geofences_min_radius;

ALTER TABLE public.program_geofences
  ADD CONSTRAINT chk_program_geofences_min_radius CHECK (radius_meters >= 10);

-- 5. Ensure public.attendance.geofence_id column exists
ALTER TABLE public.attendance
  ADD COLUMN IF NOT EXISTS geofence_id UUID NULL REFERENCES public.program_geofences(id) ON DELETE SET NULL;

-- 6. Indexes for fast lookups
CREATE INDEX IF NOT EXISTS idx_geofences_program_id
  ON public.program_geofences (program_id);

CREATE INDEX IF NOT EXISTS idx_geofences_tenant_id
  ON public.program_geofences (tenant_id);

CREATE INDEX IF NOT EXISTS idx_program_geofences_schedule_id
  ON public.program_geofences (schedule_id)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_program_geofences_program_date
  ON public.program_geofences (tenant_id, program_id, specific_date)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_attendance_geofence_id
  ON public.attendance (geofence_id);

-- 7. Attach updated_at trigger if trigger_set_updated_at() exists
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc WHERE proname = 'trigger_set_updated_at'
  ) THEN
    DROP TRIGGER IF EXISTS set_updated_at_program_geofences ON public.program_geofences;
    CREATE TRIGGER set_updated_at_program_geofences
      BEFORE UPDATE ON public.program_geofences
      FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();
  END IF;
END $$;

-- 8. Ensure Supabase PostgREST roles can access public.program_geofences
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.program_geofences TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.program_geofences TO authenticated;

COMMENT ON COLUMN public.program_geofences.schedule_id IS
  'Owning attendance_schedule for default locations (NULL allowed for legacy program-level or standalone date-specific locations)';
COMMENT ON COLUMN public.program_geofences.specific_date IS
  'When set (YYYY-MM-DD), this location is added to the schedule default locations on that date';

COMMIT;

-- 9. Reload Supabase PostgREST schema cache immediately so the API sees public.program_geofences
NOTIFY pgrst, 'reload schema';
