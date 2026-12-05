-- =====================================================================
-- 0018: Retry webhook events that failed or were never processed (1.12)
--
-- Every webhook is stored in app.webhook_events before it is processed
-- (agent rule 7). If processing failed (the AI or Meta was down, a deploy
-- stopped the process half way), the event stayed unprocessed with nothing
-- to pick it up. Each scheduler round now tries such events again, with
-- growing waits, and gives up after a few tries so one bad event cannot loop
-- forever (it stays stored, with its error, for a person to look at).
--
--   attempts     tries by the retry job (the first, live try is not counted)
--   next_try_at  not before this time; set when a try starts, so two
--                schedulers never try the same event at once
--   gave_up_at   no more tries
-- =====================================================================

ALTER TABLE app.webhook_events
  ADD COLUMN attempts    int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_try_at timestamptz,
  ADD COLUMN gave_up_at  timestamptz;

-- The retry job's search: what is not processed and not given up.
CREATE INDEX webhook_events_to_retry ON app.webhook_events (received_at)
  WHERE processed_at IS NULL AND gave_up_at IS NULL;
