-- =============================================================================
-- Normalize_full_schema.sql
-- 
-- Multi-Tenant LGU System — Complete Database Schema (3NF Normalized)
--
-- This file creates the entire database from scratch with full 3NF normalization
-- applied. It consolidates:
--   - full_schema.sql (baseline: migrations 001-013)
--   - 019_normalize_to_3nf_phase1.sql (new normalized tables)
--   - 020_normalize_to_3nf_phase1_constraints.sql (constraints & indexes)
--   - 023_normalize_to_3nf_phase4_enforcement.sql (triggers & functions)
--
-- 3NF Normalization Changes vs. full_schema.sql:
--   REMOVED: trainees.program_id, trainees.enrollment_date
--   REMOVED: trainees.notification_preferences JSONB
--   REMOVED: tenants.configuration.branding, .features, .notifications (JSONB keys)
--   REMOVED: non_attendance_dates table
--   REMOVED: attendance_schedule_overrides table
--
--   ADDED: trainee_notification_preferences table (7 typed columns)
--   ADDED: tenant_branding table (4 columns)
--   ADDED: tenant_notification_channels table (channel-specific)
--   ADDED: tenant_features table (feature flag rows)
--   ADDED: attendance_exceptions table (unified exception type)
--   ADDED: trainees.registration_status, registration_rejection_reason, 
--          registration_reviewed_by, registration_reviewed_at (for pending_registrations merge)
--   ADDED: cms_settings table with JSONB customization data
--   ADDED: cms_settings_versions table for version history and rollback
--   ADDED: cms_audit_log table for compliance and troubleshooting
--   ADDED: theme_presets table for pre-configured templates
--   ADDED: Deployed feature tables (migrations 008-019): trainee_status_records,
--          requirement_definitions, enrollment_requirements, training_requirement_files,
--          pending_registration_usernames, trainee_remarks, account_lockouts,
--          announcements, inquiry_conversations/messages, conversations/participants/messages
--   ADDED: Per-unit inventory & borrowing accountability (migration 020):
--          item_units, borrowing_slips, inventory_stock_movements, extended lendings
--   ADDED: Comprehensive trigger enforcement and audit logging
--   ADDED: 16 new performance indexes
--
-- For fresh installations, this is the recommended schema file.
-- For existing databases, use numbered migration files (019-023) instead.
--
-- Run order:
--   1.  Extensions
--   2.  Utility functions & triggers
--   3.  Platform-wide tables (tenants, users, users_tenants)
--   4.  Tenant-scoped tables (programs, trainees, items)
--   5.  Multi-tenant tables (enrollments, attendance, certificates)
--   6.  Normalized tables (trainee_notification_preferences, tenant_branding, etc.)
--   7.  CMS customization tables (cms_settings, cms_settings_versions, cms_audit_log, theme_presets)
--   8.  Audit & governance tables
--   9.  Email system tables
--   10. Indexes (base + normalized + cms)
--   11. Row-Level Security
--   12. Carried-over tables (instructors, lendings, etc.)
--   13. Platform auth tables
--   14. Enforcement triggers (registration, enrollment, attendance)
--   15. Audit logging functions
--   16. Helper & validation functions
-- =============================================================================

BEGIN;

-- =============================================================================
-- 1. EXTENSIONS
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;


-- =============================================================================
-- 2. UTILITY FUNCTIONS & TRIGGERS
-- =============================================================================

-- Automatically updates the updated_at column on every row modification
CREATE OR REPLACE FUNCTION trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;


-- =============================================================================
-- 3. PLATFORM-WIDE TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS tenants (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  name          VARCHAR(255)  UNIQUE NOT NULL,
  status        VARCHAR(20)   NOT NULL DEFAULT 'active'
                              CHECK (status IN ('active', 'inactive', 'suspended')),
  contact_email VARCHAR(255)  NOT NULL,
  contact_phone VARCHAR(50),
  address       TEXT,
  -- JSONB now only contains announcements; branding/features/notifications split into tables
  configuration JSONB         NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_tenants ON tenants;
CREATE TRIGGER set_updated_at_tenants
  BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS users (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(255)  NOT NULL,
  username      VARCHAR(255)  NOT NULL,
  password_hash VARCHAR(255)  NOT NULL,
  role          VARCHAR(50)   NOT NULL
                              CHECK (role IN (
                                'super_admin',
                                'local_admin',
                                'staff_training_coordinator',
                                'staff_inventory_manager',
                                'trainee'
                              )),
  preferred_language VARCHAR(5) NOT NULL DEFAULT 'en'
                              CHECK (preferred_language IN ('en', 'fil')),
  deleted_at    TIMESTAMPTZ   DEFAULT NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_users ON users;
CREATE TRIGGER set_updated_at_users
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS users_tenants (
  user_id    UUID        NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  tenant_id  UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  is_primary BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, tenant_id)
);


-- =============================================================================
-- 4. TENANT-SCOPED TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS programs (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           VARCHAR(255)  NOT NULL,
  description    TEXT,
  duration_weeks INTEGER       NOT NULL,
  start_date     DATE          NOT NULL,
  end_date       DATE          NOT NULL,
  status         VARCHAR(20)   NOT NULL
                               CHECK (status IN ('active', 'completed', 'upcoming', 'cancelled')),
  max_trainees   INTEGER       NOT NULL,
  instructor     VARCHAR(255),
  type_of_funding VARCHAR(255)  NOT NULL DEFAULT 'Not Specified',
  image_path     VARCHAR(500),
  thumbnail_path VARCHAR(500),
  enrollment_limit INTEGER      CHECK (enrollment_limit IS NULL OR (enrollment_limit >= 1 AND enrollment_limit <= 10000)),
  deleted_at     TIMESTAMPTZ   DEFAULT NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, name)
);

DROP TRIGGER IF EXISTS set_updated_at_programs ON programs;
CREATE TRIGGER set_updated_at_programs
  BEFORE UPDATE ON programs
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS trainees (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id)   ON DELETE CASCADE,
  user_id                 UUID          REFERENCES users(id)              ON DELETE SET NULL,
  first_name              VARCHAR(255)  NOT NULL,
  last_name               VARCHAR(255)  NOT NULL,
  middle_name             VARCHAR(255),
  email                   VARCHAR(255)  NOT NULL,
  phone                   VARCHAR(50)   NOT NULL,
  sex                     VARCHAR(10)   NOT NULL CHECK (sex IN ('Male', 'Female')),
  birth_date              DATE          NOT NULL,
  birth_place             VARCHAR(255),
  civil_status            VARCHAR(20)   CHECK (civil_status IN ('Single', 'Married', 'Widowed', 'Separated')),
  province                VARCHAR(255),
  municipality            VARCHAR(255),
  barangay                VARCHAR(255),
  street                  VARCHAR(255),
  educational_attainment  VARCHAR(50),
  course                  VARCHAR(255),
  year_graduated          VARCHAR(10),
  classification          VARCHAR(50),
  disability              VARCHAR(255),
  employment_status       VARCHAR(50),
  -- NOTE: program_id and enrollment_date REMOVED (3NF normalization)
  -- Enrollment relationship now exclusively via enrollments table
  qr_code                 VARCHAR(255)  UNIQUE,
  photo_path              VARCHAR(500),
  thumbnail_path          VARCHAR(500),
  qr_code_path            VARCHAR(500),
  password_hash           VARCHAR(255),
  emergency_contact_name  VARCHAR(255),
  emergency_contact_phone VARCHAR(50),
  status                  VARCHAR(20)   NOT NULL DEFAULT 'active'
                                        CHECK (status IN ('active', 'inactive', 'completed', 'dropped')),
  -- RA 10173 consent fields
  consent_given           BOOLEAN       NOT NULL DEFAULT false,
  consent_timestamp       TIMESTAMPTZ,
  consent_version         VARCHAR(50),
  -- NOTE: notification_preferences JSONB REMOVED (3NF normalization)
  -- Preferences now in trainee_notification_preferences table
  -- OTP & 2FA fields
  is_verified             BOOLEAN       NOT NULL DEFAULT false,
  notify_on_program_posting BOOLEAN     NOT NULL DEFAULT true,
  -- Registration status fields (replaces pending_registrations duplication)
  registration_status     VARCHAR(50)   NOT NULL DEFAULT 'completed'
                                        CHECK (registration_status IN ('pending', 'approved', 'rejected', 'completed')),
  registration_rejection_reason TEXT,
  registration_reviewed_by UUID         REFERENCES users(id) ON DELETE SET NULL,
  registration_reviewed_at TIMESTAMPTZ,
  -- Soft delete support
  deleted_at              TIMESTAMPTZ   DEFAULT NULL,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, email)
);

DROP TRIGGER IF EXISTS set_updated_at_trainees ON trainees;
CREATE TRIGGER set_updated_at_trainees
  BEFORE UPDATE ON trainees
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS items (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name               VARCHAR(255)  NOT NULL,
  description        TEXT,
  category           VARCHAR(100)  NOT NULL,
  quantity           INTEGER       NOT NULL DEFAULT 0,
  available_quantity INTEGER       NOT NULL DEFAULT 0,
  unit               VARCHAR(50)   NOT NULL,
  location           VARCHAR(255),
  qr_code            VARCHAR(255)  UNIQUE NOT NULL,
  image_path         VARCHAR(500),
  thumbnail_path     VARCHAR(500),
  qr_code_path       VARCHAR(500),
  status             VARCHAR(20)   NOT NULL
                                   CHECK (status IN ('available', 'low_stock', 'out_of_stock', 'maintenance')),
  minimum_quantity   INTEGER       NOT NULL DEFAULT 0,
  purchase_date      DATE,
  condition          VARCHAR(20)   CHECK (condition IN ('New', 'Good', 'Fair', 'Poor', 'Damaged')),
  created_by         UUID          REFERENCES users(id) ON DELETE SET NULL,
  deleted_at         TIMESTAMPTZ   DEFAULT NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, name)
);

DROP TRIGGER IF EXISTS set_updated_at_items ON items;
CREATE TRIGGER set_updated_at_items
  BEFORE UPDATE ON items
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- 5. MULTI-TENANT TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS enrollments (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  trainee_id      UUID          NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  program_id      UUID          NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  enrollment_date DATE          NOT NULL,
  completion_date DATE,
  status          VARCHAR(20)   NOT NULL DEFAULT 'enrolled'
                                CHECK (status IN ('enrolled', 'active', 'completed', 'dropped', 'failed')),
  source          VARCHAR(50)   NOT NULL DEFAULT 'direct'
                                CHECK (source IN ('social_share', 'direct', 'admin_assigned')),
  final_grade     DECIMAL(5,2),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (trainee_id, program_id)
);

DROP TRIGGER IF EXISTS set_updated_at_enrollments ON enrollments;
CREATE TRIGGER set_updated_at_enrollments
  BEFORE UPDATE ON enrollments
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS attendance (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  session_id             UUID          NOT NULL,
  trainee_id             UUID          NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  status                 VARCHAR(20)   NOT NULL
                                       CHECK (status IN ('present', 'absent', 'late', 'excused')),
  check_in_time          TIMESTAMPTZ,
  check_out_time         TIMESTAMPTZ,
  scanned_by             UUID          REFERENCES users(id) ON DELETE SET NULL,
  notes                  TEXT,
  selfie_morning_path    VARCHAR(500),
  selfie_afternoon_path  VARCHAR(500),
  morning_time_in        TIMESTAMPTZ,
  afternoon_time_out     TIMESTAMPTZ,
  late_duration_minutes  INTEGER,
  morning_status         VARCHAR(20)   CHECK (morning_status   IN ('present', 'late', 'absent', 'pending')),
  afternoon_status       VARCHAR(20)   CHECK (afternoon_status IN ('present', 'late', 'absent', 'pending')),
  gps_lat                DECIMAL(10, 7),
  gps_lng                DECIMAL(10, 7),
  gps_accuracy           DECIMAL(8, 2),
  gps_address            TEXT,
  device_info            JSONB,
  submission_method      VARCHAR(20)   DEFAULT 'manual'
                                       CHECK (submission_method IN ('self_service', 'manual', 'qr_scan')),
  attempt_number         INTEGER       DEFAULT 1,
  verified_by            UUID          REFERENCES users(id) ON DELETE SET NULL,
  verified_at            TIMESTAMPTZ,
  cv_verification        JSONB,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, trainee_id)
);

DROP TRIGGER IF EXISTS set_updated_at_attendance ON attendance;
CREATE TRIGGER set_updated_at_attendance
  BEFORE UPDATE ON attendance
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


CREATE TABLE IF NOT EXISTS certificates (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID          NOT NULL REFERENCES tenants(id)     ON DELETE CASCADE,
  enrollment_id      UUID          NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
  certificate_number VARCHAR(100)  UNIQUE NOT NULL,
  issue_date         DATE          NOT NULL,
  file_path          VARCHAR(500)  NOT NULL,
  qr_code            VARCHAR(255)  UNIQUE NOT NULL,
  qr_code_path       VARCHAR(500),
  verification_url   VARCHAR(500),
  signatory_name     VARCHAR(255),
  signatory_title    VARCHAR(255),
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_certificates ON certificates;
CREATE TRIGGER set_updated_at_certificates
  BEFORE UPDATE ON certificates
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- 6. 3NF NORMALIZED TABLES
--    These replace JSONB columns and redundant tables from full_schema.sql
-- =============================================================================

-- Temporary storage for trainee passwords during registration flow
-- When a trainee registers, their password is hashed and stored here
-- During approval, it's moved to users.password_hash and this record is deleted
-- This ensures passwords are only stored in the users table
CREATE TABLE IF NOT EXISTS pending_registration_passwords (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  trainee_id        UUID          NOT NULL UNIQUE REFERENCES trainees(id) ON DELETE CASCADE,
  password_hash     VARCHAR(255)  NOT NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Index for quick lookup by trainee_id during approval
CREATE INDEX IF NOT EXISTS idx_pending_passwords_trainee_id 
ON pending_registration_passwords(trainee_id);


-- Replaces: trainees.notification_preferences JSONB (1NF violation)
CREATE TABLE IF NOT EXISTS trainee_notification_preferences (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  trainee_id              UUID          NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  email_enabled           BOOLEAN       NOT NULL DEFAULT true,
  sms_enabled             BOOLEAN       NOT NULL DEFAULT true,
  push_enabled            BOOLEAN       NOT NULL DEFAULT true,
  in_app_enabled          BOOLEAN       NOT NULL DEFAULT true,
  weekly_digest           BOOLEAN       NOT NULL DEFAULT true,
  event_reminders         BOOLEAN       NOT NULL DEFAULT true,
  enrollment_updates      BOOLEAN       NOT NULL DEFAULT true,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, trainee_id)
);

DROP TRIGGER IF EXISTS set_updated_at_trainee_notification_preferences ON trainee_notification_preferences;
CREATE TRIGGER set_updated_at_trainee_notification_preferences
  BEFORE UPDATE ON trainee_notification_preferences
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- Replaces: tenants.configuration.branding JSONB (1NF violation)
CREATE TABLE IF NOT EXISTS tenant_branding (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  logo_url                VARCHAR(500),
  primary_color           VARCHAR(10)   NOT NULL DEFAULT '#007bff',
  secondary_color         VARCHAR(10)   NOT NULL DEFAULT '#6c757d',
  welcome_message         TEXT,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_tenant_branding ON tenant_branding;
CREATE TRIGGER set_updated_at_tenant_branding
  BEFORE UPDATE ON tenant_branding
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- Replaces: tenants.configuration.notifications JSONB (1NF violation)
CREATE TABLE IF NOT EXISTS tenant_notification_channels (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_type            VARCHAR(50)   NOT NULL CHECK (channel_type IN ('email', 'sms', 'push', 'whatsapp')),
  is_enabled              BOOLEAN       NOT NULL DEFAULT true,
  configuration           JSONB         NOT NULL DEFAULT '{}',
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, channel_type)
);

DROP TRIGGER IF EXISTS set_updated_at_tenant_notification_channels ON tenant_notification_channels;
CREATE TRIGGER set_updated_at_tenant_notification_channels
  BEFORE UPDATE ON tenant_notification_channels
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- Replaces: tenants.configuration.features JSONB (1NF violation)
CREATE TABLE IF NOT EXISTS tenant_features (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  feature_name            VARCHAR(100)  NOT NULL CHECK (feature_name IN (
                                          'inventory_management',
                                          'certificate_generation',
                                          'qr_code_attendance',
                                          'mobile_app_access',
                                          'advanced_analytics',
                                          'api_access'
                                        )),
  is_enabled              BOOLEAN       NOT NULL DEFAULT false,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, feature_name)
);

DROP TRIGGER IF EXISTS set_updated_at_tenant_features ON tenant_features;
CREATE TRIGGER set_updated_at_tenant_features
  BEFORE UPDATE ON tenant_features
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- =============================================================================
-- 9. ATTENDANCE SCHEDULES
-- =============================================================================
-- Defines program-specific attendance windows (morning/afternoon time slots)
-- One schedule per program, effective date range may span multiple years
-- Enables flexible attendance tracking for different programs
-- =============================================================================

CREATE TABLE IF NOT EXISTS attendance_schedules (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  program_id              UUID          NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  name                    VARCHAR(255)  NOT NULL,
  effective_date_start    DATE          NOT NULL,
  effective_date_end      DATE,
  morning_open            TIME          NOT NULL,
  morning_close           TIME          NOT NULL,
  morning_late_threshold  INTEGER       DEFAULT 15,
  afternoon_open          TIME          NOT NULL,
  afternoon_close         TIME          NOT NULL,
  afternoon_late_threshold INTEGER      DEFAULT 15,
  status                  VARCHAR(50)   NOT NULL DEFAULT 'active'
                                        CHECK (status IN ('active', 'inactive', 'archived')),
  created_by              UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT check_morning_times CHECK (morning_close > morning_open),
  CONSTRAINT check_afternoon_times CHECK (afternoon_close > afternoon_open),
  CONSTRAINT check_date_range CHECK (effective_date_end IS NULL OR effective_date_end >= effective_date_start),
  UNIQUE (program_id, effective_date_start, effective_date_end)
);

DROP TRIGGER IF EXISTS set_updated_at_attendance_schedules ON attendance_schedules;
CREATE TRIGGER set_updated_at_attendance_schedules
  BEFORE UPDATE ON attendance_schedules
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- Unifies: non_attendance_dates + attendance_schedule_overrides (2NF violation)
CREATE TABLE IF NOT EXISTS attendance_exceptions (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  exception_type          VARCHAR(50)   NOT NULL CHECK (exception_type IN (
                                          'no_attendance_day',
                                          'schedule_override',
                                          'makeup_session',
                                          'holiday'
                                        )),
  program_id              UUID          REFERENCES programs(id) ON DELETE CASCADE,
  trainee_id              UUID          REFERENCES trainees(id) ON DELETE CASCADE,
  exception_date          DATE          NOT NULL,
  exception_start_time    TIME,
  exception_end_time      TIME,
  reason                  VARCHAR(255),
  created_by              UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, exception_type, program_id, trainee_id, exception_date),
  CONSTRAINT valid_exception_scope CHECK (
    (program_id IS NULL AND trainee_id IS NULL) OR
    (program_id IS NOT NULL AND trainee_id IS NULL) OR
    (trainee_id IS NOT NULL)
  ),
  CONSTRAINT valid_time_range CHECK (
    exception_start_time IS NULL OR exception_end_time IS NULL OR
    exception_start_time < exception_end_time
  )
);

DROP TRIGGER IF EXISTS set_updated_at_attendance_exceptions ON attendance_exceptions;
CREATE TRIGGER set_updated_at_attendance_exceptions
  BEFORE UPDATE ON attendance_exceptions
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- 7. EMAIL OTP & BATCH NOTIFICATION SYSTEM TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS email_verifications (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(255)  NOT NULL,
  phone         VARCHAR(20),
  code          VARCHAR(6)    NOT NULL,
  method        VARCHAR(20)   NOT NULL DEFAULT 'email'
                              CHECK (method IN ('email', 'whatsapp', 'both')),
  type          VARCHAR(50)   NOT NULL DEFAULT 'email'
                              CHECK (type IN ('2fa', 'password_reset', 'email_change', 'email')),
  expires_at    TIMESTAMPTZ   NOT NULL,
  verified_at   TIMESTAMPTZ,
  user_id       UUID          REFERENCES users(id) ON DELETE SET NULL,
  trainee_id    UUID          REFERENCES trainees(id) ON DELETE SET NULL,
  attempt_count INT           NOT NULL DEFAULT 0,
  max_attempts  INT           NOT NULL DEFAULT 5,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

ALTER TABLE email_verifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Email verifications allow insert" ON email_verifications FOR INSERT WITH CHECK (true);
CREATE POLICY "Email verifications allow update" ON email_verifications FOR UPDATE USING (true) WITH CHECK (true);


CREATE TABLE IF NOT EXISTS email_batch_jobs (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  batch_type            VARCHAR(100)  NOT NULL 
                                      CHECK (batch_type IN (
                                        'program_notification',
                                        'bulk_announcement',
                                        'training_reminder',
                                        'other'
                                      )),
  reference_id          VARCHAR(255),
  total_recipients      INT           NOT NULL DEFAULT 0,
  sent_count            INT           NOT NULL DEFAULT 0,
  failed_count          INT           NOT NULL DEFAULT 0,
  skipped_count         INT           NOT NULL DEFAULT 0,
  status                VARCHAR(20)   NOT NULL DEFAULT 'pending'
                                      CHECK (status IN (
                                        'pending',
                                        'processing',
                                        'completed',
                                        'failed',
                                        'paused'
                                      )),
  error_reason          TEXT,
  rate_limit_rps        INT           DEFAULT 10,
  retry_failed_sends    BOOLEAN       DEFAULT true,
  created_by            UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  started_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_email_batch_jobs ON email_batch_jobs;
CREATE TRIGGER set_updated_at_email_batch_jobs
  BEFORE UPDATE ON email_batch_jobs
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

ALTER TABLE email_batch_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_email_batch_jobs ON email_batch_jobs;
CREATE POLICY tenant_isolation_email_batch_jobs ON email_batch_jobs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);


CREATE TABLE IF NOT EXISTS email_send_history (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_job_id      UUID          NOT NULL REFERENCES email_batch_jobs(id) ON DELETE CASCADE,
  recipient_email   VARCHAR(255)  NOT NULL,
  template_name     VARCHAR(100)  NOT NULL,
  send_status       VARCHAR(20)   NOT NULL DEFAULT 'pending'
                                  CHECK (send_status IN (
                                    'pending',
                                    'sent',
                                    'failed',
                                    'skipped',
                                    'deferred'
                                  )),
  smtp_response_code INT,
  error_message     TEXT,
  attempts          INT           NOT NULL DEFAULT 0,
  last_attempt_at   TIMESTAMPTZ,
  next_retry_at     TIMESTAMPTZ,
  sent_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_email_send_history ON email_send_history;
CREATE TRIGGER set_updated_at_email_send_history
  BEFORE UPDATE ON email_send_history
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

ALTER TABLE email_send_history ENABLE ROW LEVEL SECURITY;


-- =============================================================================
-- 8. AUDIT & GOVERNANCE TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS audit_logs (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID          REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID          REFERENCES users(id)   ON DELETE SET NULL,
  action      VARCHAR(100)  NOT NULL,
  entity_type VARCHAR(100)  NOT NULL,
  entity_id   TEXT,
  details     JSONB,
  ip_address  INET,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID          REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action      VARCHAR(100)  NOT NULL,
  entity_type VARCHAR(100)  NOT NULL,
  entity_id   TEXT          NOT NULL,
  details     JSONB,
  ip_address  INET,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feature_flags (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  feature_key   VARCHAR(100)  NOT NULL,
  enabled       BOOLEAN       NOT NULL DEFAULT false,
  configuration JSONB,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, feature_key)
);

DROP TRIGGER IF EXISTS set_updated_at_feature_flags ON feature_flags;
CREATE TRIGGER set_updated_at_feature_flags
  BEFORE UPDATE ON feature_flags
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS extension_requests (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requested_by           UUID          NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  title                  VARCHAR(255)  NOT NULL,
  description            TEXT          NOT NULL,
  business_justification TEXT,
  priority               VARCHAR(20)   NOT NULL
                                       CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  status                 VARCHAR(20)   NOT NULL DEFAULT 'submitted'
                                       CHECK (status IN (
                                         'submitted',
                                         'under_review',
                                         'approved',
                                         'in_development',
                                         'deployed',
                                         'rejected'
                                       )),
  affected_users_count   INTEGER,
  reviewed_by            UUID          REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at            TIMESTAMPTZ,
  review_notes           TEXT,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_extension_requests ON extension_requests;
CREATE TRIGGER set_updated_at_extension_requests
  BEFORE UPDATE ON extension_requests
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- 9. INDEXES - BASE TABLES
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_tenants_name   ON tenants(name);
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(status);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_role  ON users(role);

CREATE INDEX IF NOT EXISTS idx_users_tenants_user   ON users_tenants(user_id);
CREATE INDEX IF NOT EXISTS idx_users_tenants_tenant ON users_tenants(tenant_id);

CREATE INDEX IF NOT EXISTS idx_programs_tenant        ON programs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_programs_tenant_status ON programs(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_programs_tenant_dates  ON programs(tenant_id, start_date, end_date);

CREATE INDEX IF NOT EXISTS idx_trainees_tenant         ON trainees(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trainees_tenant_status  ON trainees(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_trainees_qr             ON trainees(qr_code);
CREATE INDEX IF NOT EXISTS idx_trainees_is_verified    ON trainees(tenant_id, is_verified);
CREATE INDEX IF NOT EXISTS idx_trainees_deleted_at     ON trainees(deleted_at);
CREATE INDEX IF NOT EXISTS idx_trainees_tenant_deleted ON trainees(tenant_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_trainees_registration_status ON trainees(tenant_id, registration_status) 
  WHERE registration_status IN ('pending', 'rejected');

CREATE INDEX IF NOT EXISTS idx_items_tenant          ON items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_items_tenant_category ON items(tenant_id, category);
CREATE INDEX IF NOT EXISTS idx_items_tenant_status   ON items(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_items_qr              ON items(qr_code);

CREATE INDEX IF NOT EXISTS idx_enrollments_tenant   ON enrollments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_trainee  ON enrollments(tenant_id, trainee_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_program  ON enrollments(tenant_id, program_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_status   ON enrollments(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_enrollments_trainee_status ON enrollments(trainee_id, status)
  WHERE status IN ('enrolled', 'active');

CREATE INDEX IF NOT EXISTS idx_attendance_tenant   ON attendance(tenant_id);
CREATE INDEX IF NOT EXISTS idx_attendance_session  ON attendance(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_attendance_trainee  ON attendance(tenant_id, trainee_id);
CREATE INDEX IF NOT EXISTS idx_attendance_status   ON attendance(tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_certificates_tenant     ON certificates(tenant_id);
CREATE INDEX IF NOT EXISTS idx_certificates_enrollment ON certificates(enrollment_id);
CREATE INDEX IF NOT EXISTS idx_certificates_number     ON certificates(certificate_number);
CREATE INDEX IF NOT EXISTS idx_certificates_qr         ON certificates(qr_code);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant         ON audit_logs(tenant_id)         WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_created ON audit_logs(tenant_id, created_at) WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_logs_user           ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created        ON audit_logs(created_at);

CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant  ON activity_logs(tenant_id) WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activity_logs_user    ON activity_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at);

CREATE INDEX IF NOT EXISTS idx_feature_flags_tenant ON feature_flags(tenant_id);
CREATE INDEX IF NOT EXISTS idx_feature_flags_key    ON feature_flags(feature_key);

CREATE INDEX IF NOT EXISTS idx_extension_requests_tenant   ON extension_requests(tenant_id);
CREATE INDEX IF NOT EXISTS idx_extension_requests_status   ON extension_requests(status);
CREATE INDEX IF NOT EXISTS idx_extension_requests_priority ON extension_requests(priority);


-- =============================================================================
-- 10. INDEXES - NORMALIZED TABLES
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_trainee_notification_preferences_trainee_id 
  ON trainee_notification_preferences(trainee_id);
CREATE INDEX IF NOT EXISTS idx_trainee_notification_preferences_tenant_id 
  ON trainee_notification_preferences(tenant_id);

CREATE INDEX IF NOT EXISTS idx_tenant_notification_channels_tenant_id 
  ON tenant_notification_channels(tenant_id);

CREATE INDEX IF NOT EXISTS idx_tenant_features_tenant_id 
  ON tenant_features(tenant_id);

CREATE INDEX IF NOT EXISTS idx_attendance_exceptions_tenant_id 
  ON attendance_exceptions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_attendance_exceptions_program_id 
  ON attendance_exceptions(program_id);
CREATE INDEX IF NOT EXISTS idx_attendance_exceptions_trainee_id 
  ON attendance_exceptions(trainee_id);
CREATE INDEX IF NOT EXISTS idx_attendance_exceptions_exception_date 
  ON attendance_exceptions(exception_date);

CREATE INDEX IF NOT EXISTS idx_email_verifications_email 
  ON email_verifications(email);
CREATE INDEX IF NOT EXISTS idx_email_verifications_type_expiry 
  ON email_verifications(email, type, expires_at);
CREATE INDEX IF NOT EXISTS idx_email_verifications_trainee_type 
  ON email_verifications(trainee_id, type);
CREATE INDEX IF NOT EXISTS idx_email_verifications_user_type 
  ON email_verifications(user_id, type);
CREATE INDEX IF NOT EXISTS idx_email_verifications_expires_at 
  ON email_verifications(expires_at);

CREATE INDEX IF NOT EXISTS idx_email_batch_jobs_tenant_status 
  ON email_batch_jobs(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_email_batch_jobs_reference 
  ON email_batch_jobs(reference_id);
CREATE INDEX IF NOT EXISTS idx_email_batch_jobs_created 
  ON email_batch_jobs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_send_history_batch_status 
  ON email_send_history(batch_job_id, send_status);
CREATE INDEX IF NOT EXISTS idx_email_send_history_email 
  ON email_send_history(recipient_email);
CREATE INDEX IF NOT EXISTS idx_email_send_history_retry 
  ON email_send_history(next_retry_at) 
  WHERE send_status = 'failed' AND next_retry_at IS NOT NULL;


-- =============================================================================
-- 11. ROW-LEVEL SECURITY
-- =============================================================================

ALTER TABLE programs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE trainees           ENABLE ROW LEVEL SECURITY;
ALTER TABLE items              ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollments        ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance         ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificates       ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs         ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flags      ENABLE ROW LEVEL SECURITY;
ALTER TABLE extension_requests ENABLE ROW LEVEL SECURITY;

-- Tenant isolation policies
DROP POLICY IF EXISTS tenant_isolation_programs ON programs;
CREATE POLICY tenant_isolation_programs ON programs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_trainees ON trainees;
CREATE POLICY tenant_isolation_trainees ON trainees
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_items ON items;
CREATE POLICY tenant_isolation_items ON items
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_enrollments ON enrollments;
CREATE POLICY tenant_isolation_enrollments ON enrollments
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_attendance ON attendance;
CREATE POLICY tenant_isolation_attendance ON attendance
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_certificates ON certificates;
CREATE POLICY tenant_isolation_certificates ON certificates
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_audit_logs ON audit_logs;
CREATE POLICY tenant_isolation_audit_logs ON audit_logs
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)::uuid
    OR tenant_id IS NULL
  );

DROP POLICY IF EXISTS tenant_isolation_feature_flags ON feature_flags;
CREATE POLICY tenant_isolation_feature_flags ON feature_flags
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS tenant_isolation_extension_requests ON extension_requests;
CREATE POLICY tenant_isolation_extension_requests ON extension_requests
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Super Admin bypass policies (allow if app.is_super_admin = 'true')
DROP POLICY IF EXISTS super_admin_bypass_programs ON programs;
CREATE POLICY super_admin_bypass_programs ON programs
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_trainees ON trainees;
CREATE POLICY super_admin_bypass_trainees ON trainees
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_items ON items;
CREATE POLICY super_admin_bypass_items ON items
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_enrollments ON enrollments;
CREATE POLICY super_admin_bypass_enrollments ON enrollments
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_attendance ON attendance;
CREATE POLICY super_admin_bypass_attendance ON attendance
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_certificates ON certificates;
CREATE POLICY super_admin_bypass_certificates ON certificates
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_audit_logs ON audit_logs;
CREATE POLICY super_admin_bypass_audit_logs ON audit_logs
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_feature_flags ON feature_flags;
CREATE POLICY super_admin_bypass_feature_flags ON feature_flags
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS super_admin_bypass_extension_requests ON extension_requests;
CREATE POLICY super_admin_bypass_extension_requests ON extension_requests
  USING (current_setting('app.is_super_admin', true)::boolean = true);


-- =============================================================================
-- 12. CARRIED-OVER TABLES (from full_schema.sql)
-- =============================================================================

CREATE TABLE IF NOT EXISTS instructors (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  first_name        VARCHAR(100)  NOT NULL,
  last_name         VARCHAR(100)  NOT NULL,
  middle_name       VARCHAR(100),
  email             VARCHAR(255)  NOT NULL UNIQUE,
  phone             VARCHAR(20),
  specialization    VARCHAR(255),
  bio               TEXT,
  photo_path        VARCHAR(500),
  status            VARCHAR(50)   NOT NULL DEFAULT 'active'
                                  CHECK (status IN ('active', 'inactive', 'on_leave')),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_instructors ON instructors;
CREATE TRIGGER set_updated_at_instructors
  BEFORE UPDATE ON instructors
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS program_instructors (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  program_id      UUID          NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  instructor_id   UUID          NOT NULL REFERENCES instructors(id) ON DELETE CASCADE,
  role            VARCHAR(100)  NOT NULL DEFAULT 'instructor'
                                CHECK (role IN ('instructor', 'assistant', 'guest')),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (program_id, instructor_id)
);

CREATE TABLE IF NOT EXISTS program_sessions (
  id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  program_id   UUID          NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  title        VARCHAR(255)  NOT NULL,
  description  TEXT,
  session_date DATE          NOT NULL,
  start_time   TIME          NOT NULL,
  end_time     TIME          NOT NULL,
  location     VARCHAR(255),
  session_type VARCHAR(50)   NOT NULL DEFAULT 'lecture'
                             CHECK (session_type IN ('lecture', 'lab', 'workshop', 'exam', 'seminar', 'field_trip')),
  status       VARCHAR(50)   NOT NULL DEFAULT 'scheduled'
                             CHECK (status IN ('scheduled', 'completed', 'cancelled', 'postponed')),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_program_sessions ON program_sessions;
CREATE TRIGGER set_updated_at_program_sessions
  BEFORE UPDATE ON program_sessions
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- NOTE: pending_registrations table NOT CREATED (data merged into trainees table via registration_status)
-- For backward compatibility, applications can query trainees WHERE registration_status = 'pending'

CREATE TABLE IF NOT EXISTS trainee_accounts (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID        NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  trainee_id UUID        UNIQUE NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  user_id    UUID        UNIQUE NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS item_units (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id       UUID          NOT NULL REFERENCES items(id)   ON DELETE CASCADE,
  unit_number   INTEGER       NOT NULL CHECK (unit_number >= 1),
  unit_code     VARCHAR(20)   NOT NULL,
  qr_code       VARCHAR(255)  UNIQUE NOT NULL,
  status        VARCHAR(30)   NOT NULL DEFAULT 'available'
                              CHECK (status IN ('available', 'borrowed', 'repair', 'non_functional')),
  condition     VARCHAR(20)   NOT NULL DEFAULT 'Good'
                              CHECK (condition IN ('New', 'Good', 'Fair', 'Poor', 'Damaged')),
  image_path    VARCHAR(500),
  status_notes  TEXT,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (item_id, unit_number),
  UNIQUE (item_id, unit_code)
);

DROP TRIGGER IF EXISTS set_updated_at_item_units ON item_units;
CREATE TRIGGER set_updated_at_item_units
  BEFORE UPDATE ON item_units
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS lendings (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  item_id                UUID          NOT NULL REFERENCES items(id)     ON DELETE CASCADE,
  unit_id                UUID          REFERENCES item_units(id) ON DELETE SET NULL,
  borrowing_slip_id      UUID,
  trainee_id             UUID          REFERENCES trainees(id) ON DELETE SET NULL,
  borrower_name          VARCHAR(255),
  borrower_contact       VARCHAR(100),
  borrower_address       TEXT,
  borrower_id_photo_path VARCHAR(500),
  co_borrower_name       VARCHAR(255),
  co_borrower_address    TEXT,
  co_borrower_contact    VARCHAR(100),
  condition_before       VARCHAR(20),
  condition_after        VARCHAR(20),
  return_status          VARCHAR(30)   CHECK (return_status IS NULL OR return_status IN ('available', 'repair', 'non_functional')),
  available_before       INTEGER,
  available_after        INTEGER,
  quantity               INTEGER       NOT NULL,
  lent_date              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  expected_return_date   DATE          NOT NULL,
  actual_return_date     TIMESTAMPTZ,
  status                 VARCHAR(50)   NOT NULL DEFAULT 'active'
                                       CHECK (status IN ('active', 'returned', 'overdue', 'lost')),
  notes                  TEXT,
  lent_by                UUID          REFERENCES users(id) ON DELETE SET NULL,
  returned_by            UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_lendings ON lendings;
CREATE TRIGGER set_updated_at_lendings
  BEFORE UPDATE ON lendings
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS borrowing_slips (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lending_id             UUID          REFERENCES lendings(id) ON DELETE CASCADE,
  item_id                UUID          REFERENCES items(id) ON DELETE CASCADE,
  borrower_name          VARCHAR(255)  NOT NULL,
  item_name              VARCHAR(255)  NOT NULL,
  borrowing_date         DATE          NOT NULL DEFAULT CURRENT_DATE,
  due_date               DATE          NOT NULL,
  quantity               INTEGER       NOT NULL DEFAULT 1,
  item_description       TEXT,
  borrower_contact       VARCHAR(100),
  borrower_address       TEXT,
  borrower_id_photo_path VARCHAR(500),
  co_borrower_name       VARCHAR(255),
  co_borrower_address    TEXT,
  co_borrower_contact    VARCHAR(100),
  items_summary          JSONB         DEFAULT '[]'::jsonb,
  notes                  TEXT,
  slip_number            VARCHAR(50)   UNIQUE,
  status                 VARCHAR(50)   NOT NULL DEFAULT 'active'
                                       CHECK (status IN ('active', 'returned', 'overdue')),
  generated_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  returned_at            TIMESTAMPTZ,
  created_by             UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_borrowing_slips ON borrowing_slips;
CREATE TRIGGER set_updated_at_borrowing_slips
  BEFORE UPDATE ON borrowing_slips
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

ALTER TABLE lendings
  DROP CONSTRAINT IF EXISTS lendings_borrowing_slip_id_fkey;

ALTER TABLE lendings
  ADD CONSTRAINT lendings_borrowing_slip_id_fkey
  FOREIGN KEY (borrowing_slip_id) REFERENCES borrowing_slips(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS inventory_stock_movements (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  item_id               UUID          NOT NULL REFERENCES items(id)   ON DELETE CASCADE,
  unit_id               UUID          REFERENCES item_units(id)       ON DELETE SET NULL,
  lending_id            UUID          REFERENCES lendings(id)         ON DELETE SET NULL,
  action                VARCHAR(30)   NOT NULL
                                      CHECK (action IN (
                                        'borrow',
                                        'return',
                                        'return_repair',
                                        'return_non_functional',
                                        'status_change',
                                        'stock_adjust'
                                      )),
  condition_before      VARCHAR(20),
  condition_after       VARCHAR(20),
  unit_status_before    VARCHAR(30),
  unit_status_after     VARCHAR(30),
  stocks_before         INTEGER       NOT NULL DEFAULT 0,
  borrowed_before       INTEGER       NOT NULL DEFAULT 0,
  available_before      INTEGER       NOT NULL DEFAULT 0,
  repair_before         INTEGER       NOT NULL DEFAULT 0,
  non_functional_before INTEGER       NOT NULL DEFAULT 0,
  stocks_after          INTEGER       NOT NULL DEFAULT 0,
  borrowed_after        INTEGER       NOT NULL DEFAULT 0,
  available_after       INTEGER       NOT NULL DEFAULT 0,
  repair_after          INTEGER       NOT NULL DEFAULT 0,
  non_functional_after  INTEGER       NOT NULL DEFAULT 0,
  notes                 TEXT,
  performed_by          UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_item_units_tenant_id           ON item_units(tenant_id);
CREATE INDEX IF NOT EXISTS idx_item_units_item_id             ON item_units(item_id);
CREATE INDEX IF NOT EXISTS idx_item_units_status              ON item_units(status);
CREATE INDEX IF NOT EXISTS idx_item_units_qr_code             ON item_units(qr_code);
CREATE INDEX IF NOT EXISTS idx_lendings_unit_id               ON lendings(unit_id);
CREATE INDEX IF NOT EXISTS idx_lendings_borrowing_slip_id     ON lendings(borrowing_slip_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_tenant_id      ON borrowing_slips(tenant_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_lending_id     ON borrowing_slips(lending_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_item_id        ON borrowing_slips(item_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_status         ON borrowing_slips(status);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_borrowing_date ON borrowing_slips(borrowing_date);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_due_date       ON borrowing_slips(due_date);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_slip_number    ON borrowing_slips(slip_number);
CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_id      ON inventory_stock_movements(tenant_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_id        ON inventory_stock_movements(item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_unit_id        ON inventory_stock_movements(unit_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_lending_id     ON inventory_stock_movements(lending_id);

-- Row-Level Security for inventory units, borrowing slips, and stock movements
ALTER TABLE item_units                ENABLE ROW LEVEL SECURITY;
ALTER TABLE borrowing_slips           ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_stock_movements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_item_units ON item_units;
CREATE POLICY tenant_isolation_item_units ON item_units
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS super_admin_bypass_item_units ON item_units;
CREATE POLICY super_admin_bypass_item_units ON item_units
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS tenant_isolation_borrowing_slips ON borrowing_slips;
CREATE POLICY tenant_isolation_borrowing_slips ON borrowing_slips
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS super_admin_bypass_borrowing_slips ON borrowing_slips;
CREATE POLICY super_admin_bypass_borrowing_slips ON borrowing_slips
  USING (current_setting('app.is_super_admin', true)::boolean = true);

DROP POLICY IF EXISTS tenant_isolation_stock_movements ON inventory_stock_movements;
CREATE POLICY tenant_isolation_stock_movements ON inventory_stock_movements
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

DROP POLICY IF EXISTS super_admin_bypass_stock_movements ON inventory_stock_movements;
CREATE POLICY super_admin_bypass_stock_movements ON inventory_stock_movements
  USING (current_setting('app.is_super_admin', true)::boolean = true);

-- =============================================================================
-- CMS SETTINGS TABLE (Main Configuration Store)
-- =============================================================================

-- Primary table storing the active customization configuration for each tenant
-- One record per tenant with UNIQUE constraint on tenant_id
CREATE TABLE IF NOT EXISTS cms_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL UNIQUE,
  
  -- JSONB structure containing landing page content
  -- Simplified to focus on: appearance (logo, heroBackground), hero, mission, vision, features, CTA, contact, footer
  settings_data JSONB NOT NULL DEFAULT '{
    "content": {
      "appearance": {
        "logo": "",
        "heroBackground": ""
      },
      "hero": {
        "badge": "Official Training",
        "heading": "Shape Your Future",
        "subheading": "Training",
        "ctaText": "Enroll Now",
        "trustIndicators": []
      },
      "mission": "To provide accessible training",
      "vision": "A community empowered through education",
      "features": [
        {"icon": "Wrench", "title": "Practical", "description": "Hands-on"},
        {"icon": "Award", "title": "Certified", "description": "Credentials"},
        {"icon": "Users2", "title": "Expert", "description": "Professional"},
        {"icon": "Compass", "title": "Guidance", "description": "Support"}
      ],
      "ctaBanner": {
        "badge": "Start",
        "heading": "Ready?",
        "description": "Join now",
        "ctaPrimaryText": "Enroll",
        "ctaSecondaryText": "View"
      },
      "contact": {
        "address": "Bongabong",
        "addressLine2": "Philippines",
        "phone": "+63",
        "email": "info@bmdc.edu.ph",
        "facebook": ""
      },
      "footer": {
        "companyName": "BMDC",
        "tagline": "Empowering"
      }
    }
  }',
  
  -- Metadata columns
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  updated_by_admin_id UUID,
  
  -- Foreign key constraints
  CONSTRAINT fk_cms_settings_tenant FOREIGN KEY (tenant_id) 
    REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_cms_settings_admin FOREIGN KEY (updated_by_admin_id) 
    REFERENCES users(id) ON DELETE SET NULL
);

-- Index for fast tenant lookups
CREATE INDEX IF NOT EXISTS idx_cms_settings_tenant_id 
  ON cms_settings(tenant_id);

-- Trigger to automatically update updated_at timestamp on modification
DROP TRIGGER IF EXISTS trigger_cms_settings_updated_at ON cms_settings;
CREATE TRIGGER trigger_cms_settings_updated_at
  BEFORE UPDATE ON cms_settings
  FOR EACH ROW
  EXECUTE FUNCTION trigger_set_updated_at();

-- =============================================================================
-- CMS SETTINGS VERSIONS TABLE (Version History for Rollback)
-- =============================================================================

-- Tracks configuration history for rollback and versioning
CREATE TABLE IF NOT EXISTS cms_settings_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cms_settings_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  
  -- Snapshot of the configuration at this version
  settings_data JSONB NOT NULL,
  
  -- Version tracking
  version_number INTEGER NOT NULL,
  change_summary VARCHAR(255),
  
  -- Metadata
  created_at TIMESTAMPTZ DEFAULT NOW(),
  created_by_admin_id UUID,
  
  -- Foreign key constraints
  CONSTRAINT fk_cms_versions_cms_settings FOREIGN KEY (cms_settings_id) 
    REFERENCES cms_settings(id) ON DELETE CASCADE,
  CONSTRAINT fk_cms_versions_tenant FOREIGN KEY (tenant_id) 
    REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_cms_versions_admin FOREIGN KEY (created_by_admin_id) 
    REFERENCES users(id) ON DELETE SET NULL,
  
  -- Unique constraint to prevent duplicate versions
  CONSTRAINT unique_cms_version UNIQUE(cms_settings_id, version_number)
);

-- Indexes for efficient version queries
CREATE INDEX IF NOT EXISTS idx_cms_versions_tenant_id 
  ON cms_settings_versions(tenant_id);

CREATE INDEX IF NOT EXISTS idx_cms_versions_cms_settings_id 
  ON cms_settings_versions(cms_settings_id);

CREATE INDEX IF NOT EXISTS idx_cms_versions_created_at 
  ON cms_settings_versions(created_at DESC);


-- =============================================================================
-- CMS AUDIT LOG TABLE (Audit Trail for Compliance)
-- =============================================================================

-- Tracks all customization changes for compliance and troubleshooting
CREATE TABLE IF NOT EXISTS cms_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  admin_id UUID,
  
  -- Action type: create, update, delete, import, rollback
  action VARCHAR(50) NOT NULL
    CHECK (action IN ('create', 'update', 'delete', 'import', 'rollback')),
  
  -- JSON object containing what changed
  -- Example: {"colors": {"primary": {"old": "#3B82F6", "new": "#FF0000"}}}
  changes JSONB,
  
  -- Optional IP address for tracking
  ip_address VARCHAR(45),
  
  -- Timestamp of the change
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  
  -- Foreign key constraints
  CONSTRAINT fk_cms_audit_tenant FOREIGN KEY (tenant_id) 
    REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_cms_audit_admin FOREIGN KEY (admin_id) 
    REFERENCES users(id) ON DELETE SET NULL
);

-- Indexes for efficient audit log queries
CREATE INDEX IF NOT EXISTS idx_cms_audit_tenant_id 
  ON cms_audit_log(tenant_id);

CREATE INDEX IF NOT EXISTS idx_cms_audit_admin_id 
  ON cms_audit_log(admin_id);

CREATE INDEX IF NOT EXISTS idx_cms_audit_timestamp 
  ON cms_audit_log(timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_cms_audit_action 
  ON cms_audit_log(action);


-- =============================================================================
-- THEME PRESETS TABLE (Pre-Configured Theme Templates)
-- =============================================================================

-- Pre-configured theme templates for quick setup
-- These are global presets, each tenant applies their own copy
CREATE TABLE IF NOT EXISTS theme_presets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  
  -- Preset metadata
  name VARCHAR(255) NOT NULL,
  description TEXT,
  category VARCHAR(100), -- e.g., "modern", "corporate", "creative", "bold"
  
  -- Preset configuration data (same structure as cms_settings.settings_data)
  preset_data JSONB NOT NULL,
  
  -- Metadata
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  
  -- Ensure preset names are unique
  CONSTRAINT unique_preset_name UNIQUE(name)
);

-- Index for efficient preset queries
CREATE INDEX IF NOT EXISTS idx_theme_presets_category 
  ON theme_presets(category);

CREATE INDEX IF NOT EXISTS idx_theme_presets_created_at 
  ON theme_presets(created_at DESC);

-- Trigger to automatically update updated_at timestamp on modification
DROP TRIGGER IF EXISTS trigger_theme_presets_updated_at ON theme_presets;
CREATE TRIGGER trigger_theme_presets_updated_at
  BEFORE UPDATE ON theme_presets
  FOR EACH ROW
  EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- DATABASE TRIGGER: Automatic CMS Settings Update Timestamp
-- =============================================================================

-- This trigger ensures cms_settings.updated_at is automatically updated
-- whenever the settings_data JSONB is modified
DROP TRIGGER IF EXISTS trigger_cms_settings_updated_at ON cms_settings;
CREATE TRIGGER trigger_cms_settings_updated_at
  BEFORE UPDATE ON cms_settings
  FOR EACH ROW
  EXECUTE FUNCTION trigger_set_updated_at();


-- =============================================================================
-- HELPER FUNCTION: Initialize CMS Settings for Existing Tenants
-- =============================================================================

-- Helper function to initialize cms_settings for existing tenants
-- This allows the migration to be run on existing databases with data
CREATE OR REPLACE FUNCTION initialize_cms_settings_for_existing_tenants()
RETURNS void AS $
BEGIN
  -- Insert cms_settings records for any tenants that don't already have one
  INSERT INTO cms_settings (tenant_id)
  SELECT id FROM tenants
  WHERE id NOT IN (SELECT tenant_id FROM cms_settings)
  ON CONFLICT (tenant_id) DO NOTHING;
END;
$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS anomaly_detection_configs (
  id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID          NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  enabled      BOOLEAN       NOT NULL DEFAULT false,
  alert_email  VARCHAR(255),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_anomaly_detection_configs ON anomaly_detection_configs;
CREATE TRIGGER set_updated_at_anomaly_detection_configs
  BEFORE UPDATE ON anomaly_detection_configs
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- =============================================================================
-- ANOMALY DETECTION RUNS (Track execution history)
-- =============================================================================

CREATE TABLE IF NOT EXISTS anomaly_detection_runs (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  started_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  completed_at        TIMESTAMPTZ,
  duration_seconds    INTEGER,
  total_anomalies_found INTEGER      DEFAULT 0,
  critical_count      INTEGER       DEFAULT 0,
  warning_count       INTEGER       DEFAULT 0,
  info_count          INTEGER       DEFAULT 0,
  trigger_type        VARCHAR(50),
  triggered_by        UUID          REFERENCES users(id) ON DELETE SET NULL,
  status              VARCHAR(50)   NOT NULL DEFAULT 'running'
                                    CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  error_message       TEXT,
  config_snapshot     JSONB,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_anomaly_detection_runs ON anomaly_detection_runs;
CREATE TRIGGER set_updated_at_anomaly_detection_runs
  BEFORE UPDATE ON anomaly_detection_runs
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS anomalies (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  category              VARCHAR(50)   NOT NULL,
  anomaly_type          VARCHAR(100)  NOT NULL,
  severity              VARCHAR(50)   NOT NULL
                                      CHECK (severity IN ('critical', 'warning', 'info')),
  status                VARCHAR(50)   NOT NULL DEFAULT 'open'
                                      CHECK (status IN ('open', 'investigating', 'resolved', 'dismissed')),
  description           TEXT          NOT NULL,
  recommendation        TEXT,
  detection_logic       TEXT,
  entity_type           VARCHAR(100),
  entity_id             UUID,
  entity_identifier     VARCHAR(500),
  metadata              JSONB,
  auto_resolved         BOOLEAN       DEFAULT false,
  occurrence_count      INTEGER       DEFAULT 1,
  first_occurrence_at   TIMESTAMPTZ,
  last_occurrence_at    TIMESTAMPTZ,
  detection_run_id      UUID          REFERENCES anomaly_detection_runs(id) ON DELETE SET NULL,
  detected_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  resolved_at           TIMESTAMPTZ,
  resolved_by           UUID          REFERENCES users(id) ON DELETE SET NULL,
  resolution_notes      TEXT,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_anomalies ON anomalies;
CREATE TRIGGER set_updated_at_anomalies
  BEFORE UPDATE ON anomalies
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  trainee_id    UUID          REFERENCES trainees(id) ON DELETE CASCADE,
  user_id       UUID          REFERENCES users(id)   ON DELETE CASCADE,
  subscription  JSONB         NOT NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS set_updated_at_push_subscriptions ON push_subscriptions;
CREATE TRIGGER set_updated_at_push_subscriptions
  BEFORE UPDATE ON push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id         UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token      VARCHAR(255)  NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ   NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash          TEXT          NOT NULL UNIQUE,
  expires_at          TIMESTAMPTZ   NOT NULL,
  revoked_at          TIMESTAMPTZ,
  last_used_at        TIMESTAMPTZ,
  rotated_from        UUID          REFERENCES refresh_tokens(id) ON DELETE SET NULL,
  created_ip          INET,
  created_user_agent  TEXT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user      ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash      ON refresh_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires   ON refresh_tokens(expires_at);

CREATE TABLE IF NOT EXISTS revoked_tokens (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  token       VARCHAR(500)  NOT NULL UNIQUE,
  reason      VARCHAR(255),
  revoked_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);


-- =============================================================================
-- 13. ENFORCEMENT TRIGGERS (3NF Normalization)
-- =============================================================================

-- Registration status state machine
CREATE OR REPLACE FUNCTION enforce_registration_status_transitions()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.registration_status IS DISTINCT FROM NEW.registration_status THEN
    CASE
      WHEN NEW.registration_status = 'pending' THEN
        IF OLD.registration_status NOT IN ('completed', NULL) THEN
          RAISE EXCEPTION 'Cannot transition registration status from % to pending', OLD.registration_status;
        END IF;
      WHEN NEW.registration_status = 'approved' THEN
        IF OLD.registration_status != 'pending' THEN
          RAISE EXCEPTION 'Cannot transition from % to approved (must be pending)', OLD.registration_status;
        END IF;
        IF NEW.registration_reviewed_by IS NULL OR NEW.registration_reviewed_at IS NULL THEN
          RAISE EXCEPTION 'Approval requires registration_reviewed_by and registration_reviewed_at';
        END IF;
      WHEN NEW.registration_status = 'rejected' THEN
        IF OLD.registration_status != 'pending' THEN
          RAISE EXCEPTION 'Cannot transition from % to rejected (must be pending)', OLD.registration_status;
        END IF;
        IF NEW.registration_rejection_reason IS NULL THEN
          RAISE EXCEPTION 'Rejection requires registration_rejection_reason';
        END IF;
        IF NEW.registration_reviewed_by IS NULL OR NEW.registration_reviewed_at IS NULL THEN
          RAISE EXCEPTION 'Rejection requires registration_reviewed_by and registration_reviewed_at';
        END IF;
      WHEN NEW.registration_status = 'completed' THEN
        IF OLD.registration_status != 'approved' THEN
          RAISE EXCEPTION 'Cannot transition from % to completed (must be approved)', OLD.registration_status;
        END IF;
    END CASE;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_registration_transitions ON trainees;
CREATE TRIGGER enforce_registration_transitions
  BEFORE UPDATE ON trainees
  FOR EACH ROW
  WHEN (OLD.registration_status IS DISTINCT FROM NEW.registration_status)
  EXECUTE FUNCTION enforce_registration_status_transitions();

-- Trainee status consistency
CREATE OR REPLACE FUNCTION enforce_trainee_status_consistency()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'active' AND NEW.registration_status != 'completed' THEN
    RAISE EXCEPTION 'Active trainees must have registration_status = completed';
  END IF;
  IF NEW.registration_status = 'rejected' AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'Rejected trainees cannot have status = active';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_trainee_status_consistency ON trainees;
CREATE TRIGGER enforce_trainee_status_consistency
  BEFORE INSERT OR UPDATE ON trainees
  FOR EACH ROW
  EXECUTE FUNCTION enforce_trainee_status_consistency();

-- Enrollment constraint enforcement
CREATE OR REPLACE FUNCTION enforce_enrollment_constraints()
RETURNS TRIGGER AS $$
DECLARE
  duplicate_count INT;
  current_program_capacity INT;
  current_enrollment_count INT;
BEGIN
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

  SELECT max_trainees INTO current_program_capacity
  FROM programs
  WHERE id = NEW.program_id AND tenant_id = NEW.tenant_id;

  IF current_program_capacity IS NOT NULL THEN
    SELECT COUNT(*) INTO current_enrollment_count
    FROM enrollments
    WHERE program_id = NEW.program_id
      AND tenant_id = NEW.tenant_id
      AND status IN ('enrolled', 'active')
      AND id != COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000');

    IF current_enrollment_count >= current_program_capacity THEN
      RAISE EXCEPTION 'Program has reached maximum capacity';
    END IF;
  END IF;

  -- enrollment_date and completion_date validation (if completion_date is set)
  IF NEW.completion_date IS NOT NULL AND NEW.completion_date < NEW.enrollment_date THEN
    RAISE EXCEPTION 'Completion date must be after enrollment date';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS enforce_enrollment_constraints ON enrollments;
CREATE TRIGGER enforce_enrollment_constraints
  BEFORE INSERT OR UPDATE ON enrollments
  FOR EACH ROW
  EXECUTE FUNCTION enforce_enrollment_constraints();

-- Attendance exception validation
CREATE OR REPLACE FUNCTION validate_attendance_exception()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.exception_start_time IS NOT NULL 
     AND NEW.exception_end_time IS NOT NULL 
     AND NEW.exception_start_time >= NEW.exception_end_time THEN
    RAISE EXCEPTION 'exception_start_time must be before exception_end_time';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS validate_attendance_exception ON attendance_exceptions;
CREATE TRIGGER validate_attendance_exception
  BEFORE INSERT OR UPDATE ON attendance_exceptions
  FOR EACH ROW
  EXECUTE FUNCTION validate_attendance_exception();

-- Auto-initialize trainee notification preferences
CREATE OR REPLACE FUNCTION initialize_trainee_notification_preferences()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO trainee_notification_preferences (
    tenant_id, trainee_id, 
    email_enabled, sms_enabled, push_enabled, in_app_enabled,
    weekly_digest, event_reminders, enrollment_updates,
    created_at, updated_at
  )
  VALUES (
    NEW.tenant_id, NEW.id,
    true, true, true, true, true, true, true,
    NOW(), NOW()
  )
  ON CONFLICT (tenant_id, trainee_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS initialize_trainee_notification_preferences ON trainees;
CREATE TRIGGER initialize_trainee_notification_preferences
  AFTER INSERT ON trainees
  FOR EACH ROW
  EXECUTE FUNCTION initialize_trainee_notification_preferences();

-- Auto-initialize tenant branding
CREATE OR REPLACE FUNCTION initialize_tenant_branding()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO tenant_branding (
    tenant_id, logo_url, primary_color, secondary_color,
    welcome_message, created_at, updated_at
  )
  VALUES (
    NEW.id, NULL, '#007bff', '#6c757d',
    'Welcome to ' || NEW.name, NOW(), NOW()
  )
  ON CONFLICT (tenant_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS initialize_tenant_branding ON tenants;
CREATE TRIGGER initialize_tenant_branding
  AFTER INSERT ON tenants
  FOR EACH ROW
  EXECUTE FUNCTION initialize_tenant_branding();

-- Audit logging for normalized tables
CREATE OR REPLACE FUNCTION audit_trainee_notification_preferences()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO audit_logs (tenant_id, action, entity_type, entity_id, details, created_at)
  VALUES (
    NEW.tenant_id,
    CASE WHEN TG_OP = 'DELETE' THEN 'notification_preferences.deleted'
         WHEN TG_OP = 'INSERT' THEN 'notification_preferences.created'
         ELSE 'notification_preferences.updated' END,
    'trainee_notification_preferences',
    NEW.trainee_id::TEXT,
    jsonb_build_object(
      'email_enabled', NEW.email_enabled,
      'sms_enabled', NEW.sms_enabled,
      'push_enabled', NEW.push_enabled,
      'in_app_enabled', NEW.in_app_enabled,
      'weekly_digest', NEW.weekly_digest,
      'event_reminders', NEW.event_reminders,
      'enrollment_updates', NEW.enrollment_updates
    ),
    NOW()
  );
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_trainee_notification_preferences ON trainee_notification_preferences;
CREATE TRIGGER audit_trainee_notification_preferences
  AFTER INSERT OR UPDATE OR DELETE ON trainee_notification_preferences
  FOR EACH ROW
  EXECUTE FUNCTION audit_trainee_notification_preferences();

-- Audit logging for tenant branding
CREATE OR REPLACE FUNCTION audit_tenant_branding()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO audit_logs (tenant_id, action, entity_type, entity_id, details, created_at)
  VALUES (
    NEW.tenant_id,
    CASE WHEN TG_OP = 'DELETE' THEN 'branding.deleted'
         WHEN TG_OP = 'INSERT' THEN 'branding.created'
         ELSE 'branding.updated' END,
    'tenant_branding',
    NEW.tenant_id::TEXT,
    jsonb_build_object(
      'logo_url', NEW.logo_url,
      'primary_color', NEW.primary_color,
      'secondary_color', NEW.secondary_color,
      'welcome_message', NEW.welcome_message
    ),
    NOW()
  );
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_tenant_branding ON tenant_branding;
CREATE TRIGGER audit_tenant_branding
  AFTER INSERT OR UPDATE OR DELETE ON tenant_branding
  FOR EACH ROW
  EXECUTE FUNCTION audit_tenant_branding();


-- =============================================================================
-- 14. DATA VALIDATION FUNCTION
-- =============================================================================

CREATE OR REPLACE FUNCTION validate_trainees_3nf()
RETURNS TABLE (
  issue_type VARCHAR,
  count INT,
  details TEXT
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    'duplicate_emails'::VARCHAR,
    COUNT(*)::INT,
    STRING_AGG(tenant_id::TEXT || ':' || email, ', ')
  FROM (
    SELECT tenant_id, email, COUNT(*) as cnt
    FROM trainees
    WHERE deleted_at IS NULL
    GROUP BY tenant_id, email
    HAVING COUNT(*) > 1
  ) duplicates
  GROUP BY 1;

  RETURN QUERY
  SELECT 
    'missing_notification_prefs'::VARCHAR,
    COUNT(*)::INT,
    'Trainees without trainee_notification_preferences record'
  FROM trainees t
  WHERE NOT EXISTS (
    SELECT 1 FROM trainee_notification_preferences tnp
    WHERE tnp.trainee_id = t.id AND tnp.tenant_id = t.tenant_id
  )
  AND t.deleted_at IS NULL;

  RETURN QUERY
  SELECT 
    'active_incomplete_registration'::VARCHAR,
    COUNT(*)::INT,
    STRING_AGG(id::TEXT, ', ') as ids
  FROM trainees
  WHERE status = 'active' AND registration_status != 'completed'
  AND deleted_at IS NULL
  LIMIT 1;
END;
$$ LANGUAGE plpgsql;


-- =============================================================================
-- 15. ADDITIONAL CONSTRAINTS
-- =============================================================================

-- Add CHECK constraints for 3NF invariants
ALTER TABLE trainees
ADD CONSTRAINT check_trainee_status_valid CHECK (
  status IN ('active', 'inactive', 'completed', 'dropped')
);

ALTER TABLE trainees
ADD CONSTRAINT check_registration_status_valid CHECK (
  registration_status IN ('pending', 'approved', 'rejected', 'completed')
);

ALTER TABLE trainees
ADD CONSTRAINT check_rejection_reason_consistency CHECK (
  (registration_status = 'rejected' AND registration_rejection_reason IS NOT NULL) OR
  (registration_status != 'rejected')
);

ALTER TABLE trainees
ADD CONSTRAINT check_review_timestamp_consistency CHECK (
  (registration_reviewed_at IS NOT NULL AND registration_reviewed_by IS NOT NULL) OR
  (registration_reviewed_at IS NULL AND registration_reviewed_by IS NULL)
);

ALTER TABLE programs
ADD CONSTRAINT check_program_date_order CHECK (
  start_date <= end_date
);

ALTER TABLE items
ADD CONSTRAINT check_available_quantity CHECK (
  available_quantity >= 0 AND available_quantity <= quantity
);

ALTER TABLE attendance
ADD CONSTRAINT check_attendance_time_order CHECK (
  (check_in_time IS NULL OR check_out_time IS NULL OR check_in_time <= check_out_time)
);


COMMIT;

-- =============================================================================
-- POST-INSTALLATION SUMMARY
-- =============================================================================
--
-- Schema creation complete with full 3NF normalization.
--
-- Key changes from full_schema.sql:
-- 1. Removed: trainees.program_id, trainees.enrollment_date
-- 2. Removed: trainees.notification_preferences JSONB
-- 3. Removed: non_attendance_dates, attendance_schedule_overrides tables
-- 4. Added: 5 normalized tables (preferences, branding, channels, features, exceptions)
-- 5. Added: registration_status fields to trainees
-- 6. Added: 4 CMS customization tables (cms_settings, versions, audit_log, theme_presets)
-- 7. Added: Comprehensive trigger enforcement and audit logging
-- 8. Added: 20 performance indexes
--
-- Next steps:
-- 1. Configure RLS session variables in application middleware
-- 2. Initialize tenant branding and features via API or SQL
-- 3. Backfill trainee notification preferences from existing data
-- 4. Initialize CMS settings for existing tenants (via initialize_cms_settings_for_existing_tenants())
-- 5. Update backend services to use normalized and CMS tables
--
-- =============================================================================







-- =============================================================================
-- Training Requirement Files Table
-- Stores training requirement file uploads with tenant isolation
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.training_requirement_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  
  -- Foreign Keys
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  trainee_id UUID NOT NULL REFERENCES public.trainees(id) ON DELETE CASCADE,
  uploaded_by UUID NOT NULL REFERENCES public.users(id) ON DELETE SET NULL,
  
  -- File Metadata
  requirement_type VARCHAR(255) NOT NULL,
  file_path VARCHAR(1024) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  file_size_bytes BIGINT NOT NULL,
  mime_type VARCHAR(100),
  
  -- Timestamps
  uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP,
  ocr_analysis JSONB,
  
  -- Constraints
  CONSTRAINT fk_training_req_tenant FOREIGN KEY(tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_training_req_trainee FOREIGN KEY(trainee_id) REFERENCES public.trainees(id) ON DELETE CASCADE,
  CONSTRAINT fk_training_req_uploaded_by FOREIGN KEY(uploaded_by) REFERENCES public.users(id) ON DELETE SET NULL,
  
  -- One file per requirement type per trainee (not deleted)
  UNIQUE(tenant_id, trainee_id, requirement_type, deleted_at)
);

-- Indices for performance
CREATE INDEX IF NOT EXISTS idx_training_requirement_files_trainee 
  ON public.training_requirement_files(trainee_id);

CREATE INDEX IF NOT EXISTS idx_training_requirement_files_tenant 
  ON public.training_requirement_files(tenant_id);

CREATE INDEX IF NOT EXISTS idx_training_requirement_files_uploaded_by 
  ON public.training_requirement_files(uploaded_by);

CREATE INDEX IF NOT EXISTS idx_training_requirement_files_requirement_type 
  ON public.training_requirement_files(requirement_type);

CREATE INDEX IF NOT EXISTS idx_training_requirement_files_deleted 
  ON public.training_requirement_files(deleted_at) 
  WHERE deleted_at IS NULL;

-- Enable RLS for tenant isolation
ALTER TABLE public.training_requirement_files ENABLE ROW LEVEL SECURITY;

-- RLS Policy: Users can only access requirement files for their tenant
CREATE POLICY training_requirement_files_tenant_isolation ON public.training_requirement_files
  FOR SELECT
  USING (
    tenant_id = (
      SELECT tenant_id FROM public.users WHERE id = auth.uid()
    )
  );

-- RLS Policy: Users can insert requirement files for their tenant
CREATE POLICY training_requirement_files_insert_own_tenant ON public.training_requirement_files
  FOR INSERT
  WITH CHECK (
    tenant_id = (
      SELECT tenant_id FROM public.users WHERE id = auth.uid()
    )
  );

-- RLS Policy: Users can update (soft delete) their own uploads
CREATE POLICY training_requirement_files_delete_own ON public.training_requirement_files
  FOR UPDATE
  USING (
    tenant_id = (
      SELECT tenant_id FROM public.users WHERE id = auth.uid()
    )
  );

-- Grant permissions
GRANT SELECT, INSERT, UPDATE ON public.training_requirement_files TO authenticated;
GRANT ALL ON public.training_requirement_files TO postgres;

-- Add comments for documentation
COMMENT ON TABLE public.training_requirement_files IS 
  'Stores training requirement file uploads with tenant isolation. One file per requirement type per trainee. Supports soft deletes for audit trail.';

COMMENT ON COLUMN public.training_requirement_files.requirement_type IS
  'Type of requirement: accomplished_learners_profile_form, birth_certificate_copy, marriage_certificate_copy, id_pictures, valid_id_copy, report_card_tor_copy, barangay_no_grade_certification';

COMMENT ON COLUMN public.training_requirement_files.file_path IS
  'Tenant-scoped path: /uploads/{tenant_id}/documents/trainees/{trainee_id}/{filename}';

-- =============================================================================
-- 17. DEPLOYED FEATURE TABLES (Migrations 008–019 Synced with Production DB)
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'requirement_submission_status_enum') THEN
    CREATE TYPE requirement_submission_status_enum AS ENUM (
      'pending',
      'submitted',
      'verified',
      'rejected',
      'waived'
    );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS trainee_status_records (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  trainee_id              UUID          NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  enrollment_id           UUID          NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
  graduation_status       VARCHAR(50)   NOT NULL DEFAULT 'pending'
                                        CHECK (graduation_status IN ('pending', 'graduated', 'not_completed', 'suspended')),
  graduation_date         DATE,
  certificate_id          UUID          REFERENCES certificates(id) ON DELETE SET NULL,
  employment_status       VARCHAR(50)   NOT NULL DEFAULT 'pending'
                                        CHECK (employment_status IN ('pending', 'employed', 'unemployed', 'self_employed', 'pursuing_education', 'deceased')),
  job_title               VARCHAR(255),
  employer_name           VARCHAR(255),
  job_start_date          DATE,
  job_sector              VARCHAR(100),
  skills_match            VARCHAR(50)   CHECK (skills_match IN ('exact_match', 'partial_match', 'no_match', 'not_applicable')),
  skills_match_percentage NUMERIC,
  remarks                 TEXT,
  unemployment_reason     VARCHAR(255),
  recorded_by             UUID          NOT NULL REFERENCES users(id) ON DELETE SET NULL,
  recorded_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  last_updated_by         UUID          REFERENCES users(id) ON DELETE SET NULL,
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at              TIMESTAMPTZ
);

ALTER TABLE enrollments
  ADD COLUMN IF NOT EXISTS trainee_status_record_id UUID REFERENCES trainee_status_records(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS requirement_definitions (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requirement_type    VARCHAR(100)  NOT NULL,
  display_name        VARCHAR(255)  NOT NULL,
  description         TEXT,
  is_mandatory        BOOLEAN       NOT NULL DEFAULT true,
  is_active           BOOLEAN       NOT NULL DEFAULT true,
  applicability_rules JSONB,
  display_order       INTEGER       NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS enrollment_requirements (
  id                UUID                               PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id     UUID                               NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
  requirement_id    UUID                               NOT NULL REFERENCES requirement_definitions(id) ON DELETE CASCADE,
  tenant_id         UUID                               NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  is_applicable     BOOLEAN                            NOT NULL DEFAULT true,
  submission_status requirement_submission_status_enum NOT NULL DEFAULT 'pending',
  document_url      VARCHAR(2048),
  submitted_at      TIMESTAMPTZ,
  verified_at       TIMESTAMPTZ,
  verified_by       UUID                               REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason  TEXT,
  created_at        TIMESTAMPTZ                        NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ                        NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pending_registration_usernames (
  id         UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  trainee_id UUID          NOT NULL UNIQUE REFERENCES trainees(id) ON DELETE CASCADE,
  username   VARCHAR(255)  NOT NULL UNIQUE,
  created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS trainee_remarks (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  trainee_id UUID        NOT NULL REFERENCES trainees(id) ON DELETE CASCADE,
  remark     TEXT        NOT NULL,
  created_by UUID        NOT NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  tenant_id  UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS account_lockouts (
  user_id         UUID        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  failed_attempts INTEGER     DEFAULT 0,
  locked_until    TIMESTAMP,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS announcements (
  id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  title        VARCHAR(255)  NOT NULL,
  body         TEXT          NOT NULL,
  media_url    VARCHAR(1024),
  media_type   VARCHAR(50)   DEFAULT 'none',
  is_published BOOLEAN       DEFAULT true,
  expires_at   TIMESTAMPTZ,
  tenant_id    UUID          REFERENCES tenants(id) ON DELETE CASCADE,
  created_by   UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ   DEFAULT NOW(),
  updated_at   TIMESTAMPTZ   DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inquiry_conversations (
  id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id           VARCHAR(255)  NOT NULL UNIQUE,
  user_id              UUID          REFERENCES users(id) ON DELETE SET NULL,
  student_name         VARCHAR(255)  NOT NULL,
  student_email        VARCHAR(255)  NOT NULL,
  tenant_id            UUID          REFERENCES tenants(id) ON DELETE CASCADE,
  status               VARCHAR(50)   DEFAULT 'open',
  last_message_at      TIMESTAMPTZ   DEFAULT NOW(),
  unread_admin_count   INTEGER       DEFAULT 0,
  unread_student_count INTEGER       DEFAULT 0,
  created_at           TIMESTAMPTZ   DEFAULT NOW(),
  updated_at           TIMESTAMPTZ   DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inquiry_messages (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID          REFERENCES inquiry_conversations(id) ON DELETE CASCADE,
  sender_type     VARCHAR(50)   NOT NULL,
  sender_id       UUID          REFERENCES users(id) ON DELETE SET NULL,
  sender_name     VARCHAR(255),
  message         TEXT          NOT NULL,
  created_at      TIMESTAMPTZ   DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type            VARCHAR(50)   NOT NULL CHECK (type IN ('direct', 'program_group')),
  program_id      UUID          REFERENCES programs(id) ON DELETE CASCADE,
  title           VARCHAR(255),
  last_message_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversation_participants (
  conversation_id UUID        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_read_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID          NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content         TEXT          NOT NULL CHECK (char_length(content) <= 4000),
  attachment_url  TEXT,
  attachment_type VARCHAR(100),
  attachment_name VARCHAR(255),
  is_deleted      BOOLEAN       NOT NULL DEFAULT false,
  deleted_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Call the function to ensure all existing tenants have cms_settings records
SELECT initialize_cms_settings_for_existing_tenants();

COMMIT;


