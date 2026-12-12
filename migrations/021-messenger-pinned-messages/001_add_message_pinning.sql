-- =============================================================================
-- Migration 021: Messenger Pinned Messages
-- =============================================================================
-- Adds pinning support on public.messages (supports multiple pinned messages
-- per conversation, ordered by pinned_at DESC, with integrity guard so deleted
-- messages cannot remain pinned).
-- =============================================================================

BEGIN;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pinned_by UUID REFERENCES public.users(id) ON DELETE SET NULL;

-- Ensure any already-unsent messages cannot be marked pinned before adding constraint
UPDATE public.messages
SET is_pinned = FALSE,
    pinned_at = NULL,
    pinned_by = NULL
WHERE is_deleted = TRUE AND is_pinned = TRUE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_messages_deleted_not_pinned'
  ) THEN
    ALTER TABLE public.messages
      ADD CONSTRAINT chk_messages_deleted_not_pinned
      CHECK (NOT (is_deleted AND is_pinned));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_pinned
  ON public.messages (conversation_id, pinned_at DESC)
  WHERE is_pinned = TRUE;

COMMIT;
