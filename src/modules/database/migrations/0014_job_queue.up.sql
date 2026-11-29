-- Minimal database-backed job queue (F1-6, job_queue). One row per job; `dedupe_key` is globally
-- unique so scheduling the same key twice never creates a second job. Workers claim due rows with
-- FOR UPDATE SKIP LOCKED and a lease (`locked_until`), so a crashed worker's job is picked up again.
CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue text NOT NULL,
  dedupe_key text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT jobs_dedupe_key_key UNIQUE (dedupe_key),
  CONSTRAINT jobs_queue_check CHECK (queue <> ''),
  CONSTRAINT jobs_dedupe_key_check CHECK (dedupe_key <> ''),
  CONSTRAINT jobs_status_check CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  CONSTRAINT jobs_attempts_check CHECK (attempts >= 0),
  CONSTRAINT jobs_max_attempts_check CHECK (max_attempts >= 1)
);
CREATE INDEX jobs_due_idx ON jobs (queue, run_at, id) WHERE status IN ('pending', 'running');

-- Insert, read and update only: jobs are never deleted by the application.
GRANT SELECT, INSERT, UPDATE ON jobs TO agora_app;
