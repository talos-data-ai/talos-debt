-- =====================================================================
-- 0019: Answers from the client's own documents (step 1.14)
--
-- The assistant may answer a debtor's question from the company's own
-- papers (a contract, an employment contract, an invoice, or a company-wide
-- paper such as payment instructions), not only from the debt records.
-- The scheduler reads the text of each such PDF, cuts it into short pieces
-- and stores each piece with its embedding in ai.document_chunks (0001).
-- When a debtor writes, the closest pieces from that debtor's own papers and
-- the company-wide ones are given to the AI.
--
-- ai.document_index keeps where each document stands, so a paper is read
-- once, a scan with no text is not tried again and again, and a failure is
-- tried a few times only:
--   working   being read now (started_at; taken back after 30 minutes)
--   indexed   its pieces are in ai.document_chunks
--   no_text   nothing to read (a scan or a photo): skipped
--   failed    could not be read after 3 tries
--
-- Embeddings are AI calls, so they are logged in ai.agent_runs (rule 8):
-- two new purposes, embed_document and embed_query.
-- =====================================================================

CREATE TABLE ai.document_index (
  document_id  uuid PRIMARY KEY,
  client_id    uuid NOT NULL,
  status       text NOT NULL CHECK (status IN ('working', 'indexed', 'no_text', 'failed')),
  chunks       int NOT NULL DEFAULT 0 CHECK (chunks >= 0),
  tries        int NOT NULL DEFAULT 1 CHECK (tries >= 1),
  model        text,
  error        text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  FOREIGN KEY (client_id, document_id) REFERENCES app.documents (client_id, id) ON DELETE CASCADE
);
CREATE INDEX document_index_working ON ai.document_index (started_at) WHERE status = 'working';

ALTER TABLE ai.document_index ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.document_index
  USING (client_id = app.current_client_id()) WITH CHECK (client_id = app.current_client_id());
CREATE POLICY worker_all ON ai.document_index TO talos_worker USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.document_index TO talos_app, talos_worker;

ALTER TABLE ai.agent_runs DROP CONSTRAINT agent_runs_purpose_check;
ALTER TABLE ai.agent_runs ADD CONSTRAINT agent_runs_purpose_check CHECK (purpose IN (
  'reply', 'receipt_read', 'promise_extract', 'dispute_detect', 'classify_instrument', 'legal_pack',
  'embed_document', 'embed_query'));
