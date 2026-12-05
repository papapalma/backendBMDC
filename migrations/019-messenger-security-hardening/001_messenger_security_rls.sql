-- =============================================================================
-- Migration 019: Messenger Security Hardening, Super Admin Exclusion & RLS
-- =============================================================================
-- Idempotent migration adding:
--   1. Removal of super_admin users from program_group chats and archiving/pruning
--      any direct conversations involving super_admin accounts.
--   2. Content length bound (<= 4000 chars) and descending message index for fast
--      newest-first thread queries.
--   3. Defense-in-depth Row-Level Security (RLS) policies on conversations,
--      conversation_participants, and messages enforcing tenant + participant isolation.
-- =============================================================================

BEGIN;

-- 1. Prune super_admin from all program_group chats and any direct DMs
DELETE FROM public.conversation_participants cp
USING public.users u
WHERE cp.user_id = u.id
  AND u.role = 'super_admin';

-- Remove orphaned direct conversations that no longer have 2 active non-super-admin participants
DELETE FROM public.conversations c
WHERE c.type = 'direct'
  AND (
    SELECT COUNT(*)
    FROM public.conversation_participants cp
    WHERE cp.conversation_id = c.id
  ) < 2;

-- 2. Message content length constraint & newest-first thread index
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_messages_content_max_length'
  ) THEN
    ALTER TABLE public.messages
      ADD CONSTRAINT chk_messages_content_max_length
      CHECK (char_length(content) <= 4000);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_desc
  ON public.messages (conversation_id, created_at DESC);

-- 3. Enable defense-in-depth RLS on Messenger tables
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

-- Conversations: only non-super-admin participants belonging to the conversation's tenant may read
DROP POLICY IF EXISTS messenger_conversations_select ON public.conversations;
CREATE POLICY messenger_conversations_select
  ON public.conversations
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.conversation_participants cp
      JOIN public.users u ON u.id = cp.user_id
      JOIN public.users_tenants ut ON ut.user_id = u.id
      WHERE cp.conversation_id = conversations.id
        AND cp.user_id = auth.uid()
        AND u.role <> 'super_admin'
        AND ut.tenant_id = conversations.tenant_id
    )
  );

-- Conversation participants: only members of that tenant-scoped conversation (excluding super_admin) may read
DROP POLICY IF EXISTS messenger_participants_select ON public.conversation_participants;
CREATE POLICY messenger_participants_select
  ON public.conversation_participants
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.conversation_participants self_cp
      JOIN public.conversations c ON c.id = self_cp.conversation_id
      JOIN public.users u ON u.id = self_cp.user_id
      JOIN public.users_tenants ut ON ut.user_id = u.id
      WHERE self_cp.conversation_id = conversation_participants.conversation_id
        AND self_cp.user_id = auth.uid()
        AND u.role <> 'super_admin'
        AND ut.tenant_id = c.tenant_id
    )
  );

-- Conversation participants: a user may only advance their own read cursor if active non-super-admin participant
DROP POLICY IF EXISTS messenger_participants_update_self ON public.conversation_participants;
CREATE POLICY messenger_participants_update_self
  ON public.conversation_participants
  FOR UPDATE
  USING (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.conversations c
      JOIN public.users u ON u.id = auth.uid()
      JOIN public.users_tenants ut ON ut.user_id = u.id
      WHERE c.id = conversation_participants.conversation_id
        AND u.role <> 'super_admin'
        AND ut.tenant_id = c.tenant_id
    )
  )
  WITH CHECK (user_id = auth.uid());

-- Messages: only verified tenant-scoped participants (excluding super_admin) may read
DROP POLICY IF EXISTS messenger_messages_select ON public.messages;
CREATE POLICY messenger_messages_select
  ON public.messages
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.conversation_participants cp
      JOIN public.conversations c ON c.id = cp.conversation_id
      JOIN public.users u ON u.id = cp.user_id
      JOIN public.users_tenants ut ON ut.user_id = u.id
      WHERE cp.conversation_id = messages.conversation_id
        AND cp.user_id = auth.uid()
        AND u.role <> 'super_admin'
        AND ut.tenant_id = c.tenant_id
    )
  );

-- Messages: only verified tenant-scoped participants may insert their own messages
DROP POLICY IF EXISTS messenger_messages_insert_self ON public.messages;
CREATE POLICY messenger_messages_insert_self
  ON public.messages
  FOR INSERT
  WITH CHECK (
    sender_id = auth.uid()
    AND EXISTS (
      SELECT 1
      FROM public.conversation_participants cp
      JOIN public.conversations c ON c.id = cp.conversation_id
      JOIN public.users u ON u.id = cp.user_id
      JOIN public.users_tenants ut ON ut.user_id = u.id
      WHERE cp.conversation_id = messages.conversation_id
        AND cp.user_id = auth.uid()
        AND u.role <> 'super_admin'
        AND ut.tenant_id = c.tenant_id
    )
  );

COMMIT;
