-- Story 12 (Manage Stored Payment Methods).
-- Run once in the Supabase SQL editor, after 009. Never edit after running; later changes go in a new file.

-- An optional nickname, so two methods of the same type can be told apart (BR-020): "Chase Visa".
-- Set when the method is added. It is a label, not card data: at most 4 digits in total, so a
-- card number cannot be stored in it even by mistake (the API checks the same, this is the backstop).
ALTER TABLE public.payment_methods ADD COLUMN nickname TEXT
  CHECK (nickname IS NULL OR (
    char_length(nickname) BETWEEN 1 AND 40
    AND nickname !~ '[[:cntrl:]]'
    AND char_length(regexp_replace(nickname, '[^0-9]', '', 'g')) <= 4
  ));

-- Removing a method is a soft delete (FR-042, BR-019). The API may change only is_active (and updated_at) of its own methods, and only one way: an active method may become inactive. 
-- The policy's USING sees only active rows and its WITH CHECK accepts only an inactive result, so
-- even a bug or a leaked app_user password cannot switch a removed method back on, rename it, change its type or touch another user's methods.
GRANT UPDATE (is_active, updated_at) ON public.payment_methods TO app_user;

CREATE POLICY payment_methods_deactivate_own ON public.payment_methods FOR UPDATE TO app_user
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND is_active)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid AND NOT is_active);

-- The digest job shows the nickname next to the type.
GRANT SELECT (nickname) ON public.payment_methods TO job_runner;
