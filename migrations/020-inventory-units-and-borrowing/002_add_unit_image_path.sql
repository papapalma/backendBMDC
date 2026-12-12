-- =============================================================================
-- Migration 020b: Add individual photo support to item_units (001, 002, ...)
-- =============================================================================
BEGIN;

ALTER TABLE item_units
  ADD COLUMN IF NOT EXISTS image_path VARCHAR(500);

COMMIT;
