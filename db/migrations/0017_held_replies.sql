-- =====================================================================
-- 0017: Replies held outside working hours (step 1.11)
--
-- When a person writes outside the company's working hours, the assistant's
-- reply is not sent at once (rule 5). It waits here. When working hours
-- start, the scheduler sends it, if WhatsApp's 24-hour window is still open
-- (rule 6) and nothing changed. Staff can also send it from the debtor page
-- (edited if they want) or drop it.
--
--   waiting   held, to go out at the next working time
--   sent      handed to WhatsApp (sent_message_id: the message, saved in the
--             same transaction, shows whether Meta accepted it; like
--             reminders, a message left queued by a crash is never resent)
--   dropped   staff chose not to send it
--   replaced  the person wrote again before it went out: a newer reply counts
--   expired   the 24-hour window closed first: staff were told
--
-- At most one reply waits per debtor. Only replies, never reminders: those
-- are follow_up_tasks.
-- =====================================================================

CREATE TABLE app.held_replies (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id           uuid NOT NULL REFERENCES app.clients(id),
  debtor_id           uuid NOT NULL,
  debt_id             uuid,
  phone_id            uuid NOT NULL,
  inbound_message_id  uuid NOT NULL,       -- what the person wrote
  body                text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 1000),
  ai_generated        boolean NOT NULL DEFAULT true,
  status              text NOT NULL DEFAULT 'waiting'
                      CHECK (status IN ('waiting', 'sent', 'dropped', 'replaced', 'expired')),
  sent_message_id     uuid,
  handled_by          uuid,                -- the staff member who sent or dropped it; null for the system
  handled_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, id),
  FOREIGN KEY (client_id, debtor_id)          REFERENCES app.debtors (client_id, id),
  FOREIGN KEY (client_id, debt_id)            REFERENCES app.debts (client_id, id),
  FOREIGN KEY (client_id, phone_id)           REFERENCES app.debtor_phones (client_id, id),
  FOREIGN KEY (client_id, inbound_message_id) REFERENCES app.messages (client_id, id),
  FOREIGN KEY (client_id, sent_message_id)    REFERENCES app.messages (client_id, id),
  FOREIGN KEY (client_id, handled_by)         REFERENCES app.users (client_id, id),
  CHECK ((status = 'sent') = (sent_message_id IS NOT NULL)),
  CHECK (status IN ('waiting', 'replaced') OR handled_at IS NOT NULL)
);

-- One reply waits per debtor at a time.
CREATE UNIQUE INDEX held_replies_one_waiting ON app.held_replies (debtor_id) WHERE status = 'waiting';
-- The scheduler's search: what waits.
CREATE INDEX held_replies_waiting ON app.held_replies (created_at) WHERE status = 'waiting';

CREATE TRIGGER held_replies_updated_at BEFORE UPDATE ON app.held_replies
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
CREATE TRIGGER held_replies_audit AFTER INSERT OR UPDATE OR DELETE ON app.held_replies
  FOR EACH ROW EXECUTE FUNCTION audit.log_change();

ALTER TABLE app.held_replies ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app.held_replies
  USING (client_id = app.current_client_id()) WITH CHECK (client_id = app.current_client_id());
CREATE POLICY worker_all ON app.held_replies TO talos_worker USING (true) WITH CHECK (true);
-- Kept as a record: changed, never deleted.
GRANT SELECT, INSERT, UPDATE ON app.held_replies TO talos_app, talos_worker;
REVOKE DELETE ON app.held_replies FROM talos_app, talos_worker;
