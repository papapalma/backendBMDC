-- =============================================================================
-- Migration 020: Per-Unit Inventory Tracking (001/002 QR Codes),
--                Before & After Stock/Condition Ledger, and
--                Expanded Borrower / Co-Borrower Accountability
-- =============================================================================
-- Idempotent migration for Supabase / PostgreSQL.
-- Safe to run multiple times without duplicating units or losing data.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Ensure trigger_set_updated_at() helper exists
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- -----------------------------------------------------------------------------
-- 2. Create item_units table (one row per physical stock unit: 001, 002, ...)
-- -----------------------------------------------------------------------------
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

CREATE INDEX IF NOT EXISTS idx_item_units_tenant_id ON item_units(tenant_id);
CREATE INDEX IF NOT EXISTS idx_item_units_item_id   ON item_units(item_id);
CREATE INDEX IF NOT EXISTS idx_item_units_status    ON item_units(status);
CREATE INDEX IF NOT EXISTS idx_item_units_qr_code   ON item_units(qr_code);

-- -----------------------------------------------------------------------------
-- 2b. Ensure items.deleted_at exists (in case migration 014 was not applied)
-- -----------------------------------------------------------------------------
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;

-- -----------------------------------------------------------------------------
-- 3. Create or extend borrowing_slips table (supports unified multi-unit slips)
-- -----------------------------------------------------------------------------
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

CREATE INDEX IF NOT EXISTS idx_borrowing_slips_tenant_id      ON borrowing_slips(tenant_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_lending_id     ON borrowing_slips(lending_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_item_id        ON borrowing_slips(item_id);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_status         ON borrowing_slips(status);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_borrowing_date ON borrowing_slips(borrowing_date);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_due_date       ON borrowing_slips(due_date);
CREATE INDEX IF NOT EXISTS idx_borrowing_slips_slip_number    ON borrowing_slips(slip_number);

-- If borrowing_slips already existed from migration 007, relax NOT NULL and add new columns
ALTER TABLE borrowing_slips
  ALTER COLUMN lending_id DROP NOT NULL,
  ALTER COLUMN item_id    DROP NOT NULL;

ALTER TABLE borrowing_slips
  ADD COLUMN IF NOT EXISTS borrower_address       TEXT,
  ADD COLUMN IF NOT EXISTS borrower_id_photo_path VARCHAR(500),
  ADD COLUMN IF NOT EXISTS co_borrower_name       VARCHAR(255),
  ADD COLUMN IF NOT EXISTS co_borrower_address    TEXT,
  ADD COLUMN IF NOT EXISTS co_borrower_contact    VARCHAR(100),
  ADD COLUMN IF NOT EXISTS items_summary          JSONB DEFAULT '[]'::jsonb;

-- -----------------------------------------------------------------------------
-- 4. Extend lendings table (per-unit FK, unified slip FK, accountability, before/after)
-- -----------------------------------------------------------------------------
ALTER TABLE lendings
  ALTER COLUMN borrower_contact TYPE VARCHAR(100);

ALTER TABLE lendings
  ADD COLUMN IF NOT EXISTS unit_id                UUID REFERENCES item_units(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS borrowing_slip_id      UUID REFERENCES borrowing_slips(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS borrower_address       TEXT,
  ADD COLUMN IF NOT EXISTS borrower_id_photo_path VARCHAR(500),
  ADD COLUMN IF NOT EXISTS co_borrower_name       VARCHAR(255),
  ADD COLUMN IF NOT EXISTS co_borrower_address    TEXT,
  ADD COLUMN IF NOT EXISTS co_borrower_contact    VARCHAR(100),
  ADD COLUMN IF NOT EXISTS condition_before       VARCHAR(20),
  ADD COLUMN IF NOT EXISTS condition_after        VARCHAR(20),
  ADD COLUMN IF NOT EXISTS return_status          VARCHAR(30),
  ADD COLUMN IF NOT EXISTS available_before       INTEGER,
  ADD COLUMN IF NOT EXISTS available_after        INTEGER;

ALTER TABLE lendings
  DROP CONSTRAINT IF EXISTS lendings_return_status_check;

ALTER TABLE lendings
  ADD CONSTRAINT lendings_return_status_check
  CHECK (return_status IS NULL OR return_status IN ('available', 'repair', 'non_functional'));

CREATE INDEX IF NOT EXISTS idx_lendings_unit_id           ON lendings(unit_id);
CREATE INDEX IF NOT EXISTS idx_lendings_borrowing_slip_id ON lendings(borrowing_slip_id);

-- -----------------------------------------------------------------------------
-- 5. Create inventory_stock_movements table (Before & After by Borrow & Return)
-- -----------------------------------------------------------------------------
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

CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant_id  ON inventory_stock_movements(tenant_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_id    ON inventory_stock_movements(item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_unit_id    ON inventory_stock_movements(unit_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_lending_id ON inventory_stock_movements(lending_id);

-- -----------------------------------------------------------------------------
-- 5b. Row-Level Security (aligned with 000_Normalize_full_schema.sql)
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- 6. Idempotent Backfill: generate 001..N item_units for existing items
--    Pure set-based SQL (avoids PL/pgSQL SELECT INTO which trips Supabase
--    Dashboard's auto-RLS rewriter). Respects active/overdue lendings.
-- -----------------------------------------------------------------------------
WITH item_loan_counts AS (
  SELECT
    i.id AS item_id,
    i.tenant_id,
    i.quantity,
    LEAST(
      GREATEST(
        COALESCE(SUM(l.quantity) FILTER (WHERE l.status IN ('active', 'overdue')), 0)::integer,
        GREATEST(0, i.quantity - COALESCE(i.available_quantity, i.quantity))
      ),
      i.quantity
    ) AS active_borrowed_qty,
    CASE
      WHEN i.condition IN ('New', 'Good', 'Fair', 'Poor', 'Damaged') THEN i.condition
      ELSE 'Good'
    END AS default_cond
  FROM items i
  LEFT JOIN lendings l ON l.item_id = i.id
  WHERE i.deleted_at IS NULL
    AND i.quantity > 0
    AND NOT EXISTS (SELECT 1 FROM item_units u WHERE u.item_id = i.id)
  GROUP BY i.id, i.tenant_id, i.quantity, i.available_quantity, i.condition
)
INSERT INTO item_units (
  tenant_id, item_id, unit_number, unit_code, qr_code, status, condition
)
SELECT
  c.tenant_id,
  c.item_id,
  gs.seq_num,
  LPAD(gs.seq_num::text, 3, '0') AS unit_code,
  'UNIT-'
    || UPPER(SUBSTRING(REPLACE(c.tenant_id::text, '-', '') FROM 1 FOR 8))
    || '-'
    || UPPER(REPLACE(c.item_id::text, '-', ''))
    || '-'
    || LPAD(gs.seq_num::text, 3, '0') AS qr_code,
  CASE WHEN gs.seq_num <= c.active_borrowed_qty THEN 'borrowed' ELSE 'available' END AS status,
  c.default_cond AS condition
FROM item_loan_counts c
CROSS JOIN LATERAL generate_series(1, c.quantity) AS gs(seq_num)
ON CONFLICT (item_id, unit_number) DO NOTHING;

-- Keep items.available_quantity in sync with available unit count
UPDATE items i
   SET available_quantity = (
         SELECT COUNT(*)
           FROM item_units u
          WHERE u.item_id = i.id
            AND u.status = 'available'
       )
 WHERE i.deleted_at IS NULL
   AND EXISTS (SELECT 1 FROM item_units u WHERE u.item_id = i.id);

-- Link existing borrowing_slips -> lendings.borrowing_slip_id where missing
UPDATE lendings l
   SET borrowing_slip_id = bs.id
  FROM borrowing_slips bs
 WHERE bs.lending_id = l.id
   AND l.borrowing_slip_id IS NULL;

COMMIT;

-- =============================================================================
-- VERIFICATION QUERIES (run after migration to verify integrity)
-- =============================================================================
-- 1. Verify tables & counts:
-- SELECT
--   (SELECT COUNT(*) FROM item_units) AS total_units,
--   (SELECT COUNT(*) FROM inventory_stock_movements) AS total_movements;
--
-- 2. Verify stock formula per item (Available = Stocks - Borrowed - Repair - Non-functional):
-- SELECT
--   i.name,
--   COUNT(u.id) AS stocks,
--   COUNT(*) FILTER (WHERE u.status = 'borrowed') AS borrowed,
--   COUNT(*) FILTER (WHERE u.status = 'repair') AS repair,
--   COUNT(*) FILTER (WHERE u.status = 'non_functional') AS non_functional,
--   COUNT(*) FILTER (WHERE u.status = 'available') AS available,
--   i.available_quantity AS cached_available
-- FROM items i
-- LEFT JOIN item_units u ON u.item_id = i.id
-- WHERE i.deleted_at IS NULL
-- GROUP BY i.id, i.name, i.available_quantity
-- ORDER BY i.name;
