-- Security review fixes for Stories 12 and 18 (2026-12-10).
-- Run once in the Supabase SQL editor, after 011. Never edit after running; later changes go in a new file.

-- 1. Story 18: deletion-code emails get their own small daily allowance (5 per user per UTC day), so
--    asking for codes can never use up the whole daily email cap (SEC-048) and silently stop that
--    day's reminder digest. They still count toward the cap. The count lives on the code row and is
--    not reset by a new code, so it also bounds wrong guesses per day (5 codes x 5 attempts).
ALTER TABLE public.account_deletion_codes
  ADD COLUMN codes_day  DATE NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
  ADD COLUMN codes_sent SMALLINT NOT NULL DEFAULT 1 CHECK (codes_sent BETWEEN 1 AND 5);
GRANT UPDATE (codes_day, codes_sent) ON public.account_deletion_codes TO app_user;

-- 2. Story 12: the nickname backstop. The API stores the nickname NFKC-normalised (full-width
--    digits become ASCII) and counts every kind of digit; the database checks that the value is
--    normalised, so full-width digits cannot slip past the ASCII digit count below, and refuses
--    invisible formatting characters (zero-width, bidirectional overrides and isolates, BOM).
--    Digits of other scripts (Arabic-Indic and so on) are caught by the API's \p{Nd} count only.
ALTER TABLE public.payment_methods DROP CONSTRAINT payment_methods_nickname_check;
ALTER TABLE public.payment_methods ADD CONSTRAINT payment_methods_nickname_check
  CHECK (nickname IS NULL OR (
    char_length(nickname) BETWEEN 1 AND 40
    AND nickname IS NFKC NORMALIZED
    AND nickname !~ '[[:cntrl:]]'
    AND nickname !~ '[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]'
    AND char_length(regexp_replace(nickname, '[^0-9]', '', 'g')) <= 4
  ));

-- 3. Story 18 (SEC-066): a de-identified ledger row keeps no other identifier either. When the
--    user link is cleared because the profile is gone (account deletion, BR-036), the trigger also
--    clears request_id (which appears in request logs) and idempotency_key. They may change in no
--    other case. Same function as migration 008 otherwise.
CREATE OR REPLACE FUNCTION public.enforce_billing_immutability() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS
$$
DECLARE
  de_identifying boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing records cannot be deleted';
  END IF;

  de_identifying := OLD.user_id IS NOT NULL AND NEW.user_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = OLD.user_id);
  IF de_identifying THEN
    NEW.request_id := NULL;
    NEW.idempotency_key := NULL;
  END IF;

  IF NEW.transaction_id <> OLD.transaction_id OR
     NEW.amount         <> OLD.amount         OR
     NEW.due_date       <> OLD.due_date       OR
     NEW.paid_on        <> OLD.paid_on        OR
     NEW.created_at     <> OLD.created_at     OR
     NEW.created_by     <> OLD.created_by     OR
     (NOT de_identifying AND NEW.request_id      IS DISTINCT FROM OLD.request_id) OR
     (NOT de_identifying AND NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key) THEN
    RAISE EXCEPTION 'billing records are immutable';
  END IF;

  IF NEW.status <> OLD.status AND NOT (OLD.status = 'paid' AND NEW.status = 'due') THEN
    RAISE EXCEPTION 'billing records only support a paid -> due transition';
  END IF;

  -- A link may only be cleared, never set or re-pointed, and only once its target no longer exists.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id AND
     (NEW.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.profiles WHERE id = OLD.user_id)) THEN
    RAISE EXCEPTION 'billing user_id can only be cleared when the profile no longer exists';
  END IF;
  IF NEW.subscription_id IS DISTINCT FROM OLD.subscription_id AND
     (NEW.subscription_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.subscriptions WHERE id = OLD.subscription_id)) THEN
    RAISE EXCEPTION 'billing subscription_id can only be cleared when the subscription no longer exists';
  END IF;
  IF NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id AND
     (NEW.payment_method_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.payment_methods WHERE id = OLD.payment_method_id)) THEN
    RAISE EXCEPTION 'billing payment_method_id can only be cleared when the payment method no longer exists';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.enforce_billing_immutability() FROM PUBLIC, anon, authenticated;
