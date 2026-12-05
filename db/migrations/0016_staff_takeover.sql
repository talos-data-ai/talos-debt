-- =====================================================================
-- 0016: Staff take over a conversation (step 1.15)
--
-- A staff member can answer a debtor by hand. While they do, the AI
-- assistant does not answer that debtor: their messages are kept and staff
-- are told instead. Sending a reply by hand takes over at once; "hand back"
-- clears it.
--
--   agent_paused_at  when staff took over (null: the assistant answers)
--   agent_paused_by  who took over (null when it was not a person)
--
-- Changes to app.debtors are already written to the audit log (0001).
-- =====================================================================

ALTER TABLE app.debtors
  ADD COLUMN agent_paused_at timestamptz,
  ADD COLUMN agent_paused_by uuid;

ALTER TABLE app.debtors
  ADD CONSTRAINT debtors_agent_paused_by_fkey FOREIGN KEY (client_id, agent_paused_by) REFERENCES app.users (client_id, id),
  ADD CONSTRAINT debtors_agent_paused_check CHECK (agent_paused_by IS NULL OR agent_paused_at IS NOT NULL);
