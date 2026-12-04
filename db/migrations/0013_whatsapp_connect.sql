-- =====================================================================
-- 0013: Each company connects its own WhatsApp number (Talos as a Meta Tech Provider)
--
-- Debtors get reminders from the company's own number and name, not from a
-- Talos number. The company connects its number from the dashboard with
-- Meta's sign-up window (Embedded Signup). Meta gives Talos a token that
-- works only for that company's WhatsApp account; it is sealed by the API
-- (AES-256-GCM, key only in the API's secrets) and the app role can never
-- read the table it is kept in.
--
-- 1. app.sender_numbers: a number belongs to a company (client_id) or to
--    Talos (client_id null). Companies see only their own and Talos's.
-- 2. app.sender_secrets: the sealed token and the two-step PIN, reached only
--    through app.save_whatsapp_number(), app.whatsapp_secret() and
--    app.disconnect_whatsapp().
-- 3. Message templates per company: Meta's template id, why it was refused,
--    and a new purpose for the Nafath number sent to a company's owner.
-- 4. app.client_messaging_block(): nothing is sent without a working number
--    (whatsapp_not_connected).
-- 5. app.whatsapp_signup_stops: where a company stopped in Meta's sign-up
--    window, so the dashboard shows help for that step and Talos's team can
--    call them.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Numbers
-- ---------------------------------------------------------------------

ALTER TABLE app.sender_numbers
  ADD COLUMN client_id    uuid REFERENCES app.clients(id) ON DELETE CASCADE,
  -- Meta's review of the display name: until approved, Meta may limit sending.
  ADD COLUMN name_status  text NOT NULL DEFAULT 'unknown'
                          CHECK (name_status IN ('pending', 'approved', 'declined', 'unknown')),
  -- The company keeps using the WhatsApp Business app on the same number.
  ADD COLUMN coexistence  boolean NOT NULL DEFAULT false,
  ADD COLUMN connected_by uuid REFERENCES app.users(id) ON DELETE SET NULL,
  ADD COLUMN connected_at timestamptz,
  -- What Meta said when the last step failed, in plain words for staff.
  ADD COLUMN last_error   text,
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT sender_numbers_own_not_shared CHECK (client_id IS NULL OR NOT is_shared);

-- connecting: saved, but Meta has not finished (registration failed, or waiting).
ALTER TABLE app.sender_numbers DROP CONSTRAINT sender_numbers_status_check;
ALTER TABLE app.sender_numbers ADD CONSTRAINT sender_numbers_status_check
  CHECK (status IN ('connecting', 'active', 'restricted', 'disabled'));

-- One working number per company. An old one is disabled when a new one is connected.
CREATE UNIQUE INDEX sender_numbers_one_per_client ON app.sender_numbers (client_id)
  WHERE client_id IS NOT NULL AND status <> 'disabled';
CREATE INDEX sender_numbers_waba ON app.sender_numbers (waba_id);

CREATE TRIGGER sender_numbers_updated_at BEFORE UPDATE ON app.sender_numbers
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
CREATE TRIGGER sender_numbers_audit AFTER INSERT OR UPDATE OR DELETE ON app.sender_numbers
  FOR EACH ROW EXECUTE FUNCTION audit.log_change();

-- A company sees its own number and Talos's; never another company's.
ALTER TABLE app.sender_numbers ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_own_and_talos ON app.sender_numbers FOR SELECT
  USING (client_id IS NULL OR client_id = app.current_client_id());
CREATE POLICY worker_all ON app.sender_numbers TO talos_worker USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------
-- 2. Secrets: only through the functions below
-- ---------------------------------------------------------------------

CREATE TABLE app.sender_secrets (
  sender_number_id uuid PRIMARY KEY REFERENCES app.sender_numbers(id) ON DELETE CASCADE,
  token_enc        bytea NOT NULL,   -- Meta's business token for this company, sealed by the API
  pin_enc          bytea,            -- the two-step verification PIN Talos set when registering
  updated_at       timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON app.sender_secrets FROM PUBLIC, talos_app, talos_worker;

-- Saves the number a company just connected (or the result of trying again).
-- Runs for the company in app.client_id; the API checks the person is an owner or admin.
-- A number already connected to another company (or Talos's own) is refused:
--   TL010 number_taken.
-- p_token_enc null keeps the saved token; p_pin_enc null keeps the saved PIN.
CREATE FUNCTION app.save_whatsapp_number(
  p_waba_id text, p_phone_number_id text, p_display_phone text, p_display_name text,
  p_name_status text, p_coexistence boolean, p_status text, p_error text,
  p_token_enc bytea, p_pin_enc bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_client uuid := app.current_client_id();
  v_user   uuid := app.current_user_id();
  v_id     uuid;
  v_owner  uuid;
BEGIN
  IF v_client IS NULL THEN RAISE EXCEPTION 'app.client_id is not set'; END IF;
  IF p_status NOT IN ('connecting', 'active') THEN RAISE EXCEPTION 'status must be connecting or active'; END IF;

  SELECT id, client_id INTO v_id, v_owner FROM app.sender_numbers WHERE phone_number_id = p_phone_number_id FOR UPDATE;
  IF v_id IS NOT NULL AND v_owner IS DISTINCT FROM v_client THEN
    RAISE EXCEPTION 'number_taken' USING ERRCODE = 'TL010';
  END IF;
  IF v_id IS NULL AND p_token_enc IS NULL THEN RAISE EXCEPTION 'a new number needs its token'; END IF;

  -- The company's earlier number stops being used.
  UPDATE app.sender_numbers SET status = 'disabled'
   WHERE client_id = v_client AND phone_number_id <> p_phone_number_id AND status <> 'disabled';
  DELETE FROM app.sender_secrets s USING app.sender_numbers n
   WHERE s.sender_number_id = n.id AND n.client_id = v_client AND n.status = 'disabled';

  IF v_id IS NULL THEN
    INSERT INTO app.sender_numbers (client_id, provider, phone_number_id, waba_id, display_phone, display_name, is_shared,
                                    name_status, coexistence, status, last_error, connected_by, connected_at)
    VALUES (v_client, 'meta_cloud_api', p_phone_number_id, p_waba_id, p_display_phone, p_display_name, false,
            p_name_status, p_coexistence, p_status, p_error, v_user, now())
    RETURNING id INTO v_id;
  ELSE
    UPDATE app.sender_numbers
       SET waba_id = p_waba_id, display_phone = p_display_phone, display_name = p_display_name,
           name_status = p_name_status, coexistence = p_coexistence, status = p_status, last_error = p_error,
           connected_by = coalesce(v_user, connected_by),
           connected_at = CASE WHEN p_token_enc IS NOT NULL THEN now() ELSE connected_at END
     WHERE id = v_id;
  END IF;

  IF p_token_enc IS NOT NULL THEN
    INSERT INTO app.sender_secrets (sender_number_id, token_enc, pin_enc) VALUES (v_id, p_token_enc, p_pin_enc)
    ON CONFLICT (sender_number_id) DO UPDATE
      SET token_enc = EXCLUDED.token_enc, pin_enc = coalesce(EXCLUDED.pin_enc, app.sender_secrets.pin_enc), updated_at = now();
  ELSIF p_pin_enc IS NOT NULL THEN
    UPDATE app.sender_secrets SET pin_enc = p_pin_enc, updated_at = now() WHERE sender_number_id = v_id;
  END IF;

  UPDATE app.clients SET sender_number_id = v_id WHERE id = v_client;
  RETURN v_id;
END $$;

-- The sealed token and PIN of a number of the company in app.client_id. Nothing for any other number.
CREATE FUNCTION app.whatsapp_secret(p_sender_number_id uuid) RETURNS TABLE (token_enc bytea, pin_enc bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.token_enc, s.pin_enc
    FROM app.sender_secrets s
    JOIN app.sender_numbers n ON n.id = s.sender_number_id
   WHERE s.sender_number_id = p_sender_number_id
     AND n.client_id IS NOT NULL AND n.client_id = app.current_client_id()
$$;

-- Stops using the company's own number in Talos and forgets its token. The number
-- itself stays the company's on WhatsApp. Returns false when there was none.
CREATE FUNCTION app.disconnect_whatsapp() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_client uuid := app.current_client_id(); v_n int;
BEGIN
  IF v_client IS NULL THEN RAISE EXCEPTION 'app.client_id is not set'; END IF;
  UPDATE app.sender_numbers SET status = 'disabled' WHERE client_id = v_client AND status <> 'disabled';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM app.sender_secrets s USING app.sender_numbers n
   WHERE s.sender_number_id = n.id AND n.client_id = v_client;
  UPDATE app.clients SET sender_number_id = NULL
   WHERE id = v_client AND sender_number_id IN (SELECT id FROM app.sender_numbers WHERE client_id = v_client);
  RETURN v_n > 0;
END $$;

REVOKE ALL ON FUNCTION app.save_whatsapp_number(text, text, text, text, text, boolean, text, text, bytea, bytea),
                       app.whatsapp_secret(uuid), app.disconnect_whatsapp() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.save_whatsapp_number(text, text, text, text, text, boolean, text, text, bytea, bytea),
                          app.whatsapp_secret(uuid), app.disconnect_whatsapp() TO talos_app;

-- ---------------------------------------------------------------------
-- 3. Templates per company
-- ---------------------------------------------------------------------

-- nafath_code: the Nafath number sent to a company's owner from Talos's own number (5.4).
ALTER TABLE app.message_templates DROP CONSTRAINT message_templates_purpose_check;
ALTER TABLE app.message_templates ADD CONSTRAINT message_templates_purpose_check
  CHECK (purpose IN ('first_reminder', 'follow_up', 'promise_reminder', 'final_notice',
                     'payment_received', 'payment_rejected', 'nafath_code'));
-- disabled: Meta turned the template off for good.
ALTER TABLE app.message_templates DROP CONSTRAINT message_templates_approval_status_check;
ALTER TABLE app.message_templates ADD CONSTRAINT message_templates_approval_status_check
  CHECK (approval_status IN ('draft', 'submitted', 'approved', 'rejected', 'paused', 'disabled'));

ALTER TABLE app.message_templates
  ADD COLUMN meta_template_id text,          -- Meta's id, once submitted to the company's WhatsApp account
  ADD COLUMN status_reason    text,          -- why Meta refused or paused it
  ADD COLUMN submitted_at     timestamptz,
  ADD COLUMN updated_at       timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX message_templates_meta_id ON app.message_templates (meta_template_id) WHERE meta_template_id IS NOT NULL;
CREATE TRIGGER message_templates_updated_at BEFORE UPDATE ON app.message_templates
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

-- ---------------------------------------------------------------------
-- 4. Nothing is sent without a working number
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app.client_messaging_block(p_client uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
           WHEN c.status = 'onboarding'                                    THEN 'setup_not_finished'
           WHEN c.status <> 'active'                                       THEN 'account_not_active'
           WHEN c.authorization_signed_at IS NULL                          THEN 'no_authorization'
           WHEN c.billing_status = 'unpaid'                                THEN 'payment_needed'
           WHEN c.billing_status = 'cancelled'
             OR (c.cancel_at_period_end AND c.billing_status = 'active' AND c.paid_until <= now())
                                                                           THEN 'subscription_ended'
           WHEN c.billing_status = 'trial'
            AND app.free_until(c.trial_ends_at, c.founding_member) <= now() THEN 'trial_ended'
           WHEN NOT EXISTS (SELECT 1 FROM app.sender_numbers n
                             WHERE n.id = c.sender_number_id AND n.status = 'active')
                                                                           THEN 'whatsapp_not_connected'
         END
    FROM app.clients c
   WHERE c.id = p_client
$$;

-- ---------------------------------------------------------------------
-- 5. Where a company stopped in Meta's sign-up window
-- ---------------------------------------------------------------------

CREATE TABLE app.whatsapp_signup_stops (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES app.clients(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES app.users(id) ON DELETE SET NULL,
  -- cancelled: closed Meta's window; error: Meta reported a problem; blocked: the window could not open.
  outcome     text NOT NULL CHECK (outcome IN ('cancelled', 'error', 'blocked')),
  step        text CHECK (step ~ '^[A-Z0-9_]{1,80}$'),        -- Meta's name for the screen they were on
  message     text CHECK (length(message) <= 300),            -- Meta's words, for an error
  -- Talos's team was emailed about this one (at most one email per company every 30 minutes).
  team_told   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_signup_stops_client ON app.whatsapp_signup_stops (client_id, created_at DESC);

ALTER TABLE app.whatsapp_signup_stops ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.whatsapp_signup_stops
  USING (client_id = app.current_client_id()) WITH CHECK (client_id = app.current_client_id());
CREATE POLICY worker_all ON app.whatsapp_signup_stops TO talos_worker USING (true) WITH CHECK (true);
-- Added only: nobody changes or removes what happened.
GRANT SELECT, INSERT ON app.whatsapp_signup_stops TO talos_app, talos_worker;
REVOKE UPDATE, DELETE ON app.whatsapp_signup_stops FROM talos_app;
