-- Story 18 (Delete My Account): the one-time code emailed before deletion (FR-100, SEC-070).
-- Run once in the Supabase SQL editor, after 010. Never edit after running; later changes go in a new file.
-- The deletion itself needs no schema change: deleting the auth user cascades from profiles to every
-- user-owned table and de-identifies the billing ledger (migrations 001, 002, 008; BR-036, BR-037).

-- At most one code per user: asking again replaces it. Only a keyed hash (HMAC-SHA256 with a
-- server-side secret) is stored, never the code. The row goes with the account (cascade).
CREATE TABLE public.account_deletion_codes (
  user_id     UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at  TIMESTAMPTZ NOT NULL,
  -- Wrong codes entered; at 5 the code no longer works.
  attempts    SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  -- Set when a correct code is accepted, so it works once; cleared only if the deletion then fails.
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The API role: its own row only. No DELETE: a code ends by expiring, being used, or the account going.
GRANT SELECT, INSERT, UPDATE (code_hash, expires_at, attempts, used_at, created_at) ON public.account_deletion_codes TO app_user;
ALTER TABLE public.account_deletion_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY account_deletion_codes_own ON public.account_deletion_codes FOR ALL TO app_user
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);

-- Defence in depth: the Data API roles and the job role get nothing.
REVOKE ALL ON public.account_deletion_codes FROM anon, authenticated;
