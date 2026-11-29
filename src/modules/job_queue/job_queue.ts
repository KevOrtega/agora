import type { SqlClient } from "../database/index.js";

export type JobStatus = "pending" | "running" | "done" | "failed" | "cancelled";

export interface Job {
  id: string;
  queue: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
  runAt: Date;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export interface ScheduleInput {
  queue: string;
  /** Globally unique. Scheduling an existing key is a no-op (unless that job was cancelled). */
  dedupeKey: string;
  runAt: Date;
  payload?: Record<string, unknown>;
  /** Total number of runs allowed, including the first one. Default 3. */
  maxAttempts?: number;
}

export interface ScheduleResult {
  /** Null when a job with the same key already exists and was left untouched. */
  id: string | null;
  created: boolean;
}

export interface ClaimOptions {
  queue?: string;
  limit?: number;
}

export interface FailOptions {
  /** When the job may run again if attempts remain. Default: the current time. */
  retryAt?: Date;
}

export interface JobQueue {
  schedule(input: ScheduleInput): Promise<ScheduleResult>;
  /** Claims due jobs (run_at <= now) with a lease and counts one attempt for each. */
  claimDue(options?: ClaimOptions): Promise<Job[]>;
  /** Marks a running job done. False when it is no longer running (e.g. cancelled meanwhile). */
  complete(id: string): Promise<boolean>;
  /** Records a failure: back to pending while attempts remain, otherwise failed. Null if not running. */
  fail(id: string, error: string, options?: FailOptions): Promise<"pending" | "failed" | null>;
  /** Cancels a pending or running job. False when there is none to cancel. */
  cancelByKey(dedupeKey: string): Promise<boolean>;
  /** Cancels every pending or running job whose key starts with `prefix`; returns how many. */
  cancelByKeyPrefix(prefix: string): Promise<number>;
  getByKey(dedupeKey: string): Promise<Job | undefined>;
}

export interface JobQueueOptions {
  /** Injected clock (tests use a simulated one). */
  now?: () => Date;
  /** How long a claimed job stays locked before another worker may take it over. Default 5 minutes. */
  leaseMs?: number;
}

interface JobRow {
  id: string;
  queue: string;
  dedupe_key: string;
  payload: Record<string, unknown>;
  run_at: Date | string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
}

const COLUMNS = "id::text AS id, queue, dedupe_key, payload, run_at, status, attempts, max_attempts, last_error";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_ERROR_LENGTH = 2000;

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    queue: row.queue,
    dedupeKey: row.dedupe_key,
    payload: row.payload,
    runAt: new Date(row.run_at),
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    lastError: row.last_error,
  };
}

function assertDate(value: Date, name: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new TypeError(`${name} must be a valid Date`);
}

/**
 * Database-backed job queue. Claiming uses `FOR UPDATE SKIP LOCKED`, so concurrent workers on a
 * real PostgreSQL never claim the same row. PGlite is a single-connection engine: concurrent
 * workers cannot be reproduced in tests, which assert sequential claim semantics and the lease.
 */
export function createJobQueue(client: SqlClient, options: JobQueueOptions = {}): JobQueue {
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("leaseMs must be a positive integer");

  return {
    async schedule(input) {
      if (input.queue === "" || input.dedupeKey === "") throw new TypeError("queue and dedupeKey are required");
      assertDate(input.runAt, "runAt");
      const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new TypeError("maxAttempts must be >= 1");
      // A cancelled job is revived (the same key may be needed again after a cancellation);
      // a pending, running, done or failed one is left untouched.
      const res = await client.query<{ id: string }>(
        `INSERT INTO jobs (queue, dedupe_key, payload, run_at, max_attempts)
         VALUES ($1, $2, $3::jsonb, $4::timestamptz, $5)
         ON CONFLICT (dedupe_key) DO UPDATE
           SET queue = EXCLUDED.queue, payload = EXCLUDED.payload, run_at = EXCLUDED.run_at,
               max_attempts = EXCLUDED.max_attempts, status = 'pending', attempts = 0,
               locked_until = NULL, last_error = NULL, updated_at = clock_timestamp()
           WHERE jobs.status = 'cancelled'
         RETURNING id::text AS id`,
        [input.queue, input.dedupeKey, JSON.stringify(input.payload ?? {}), input.runAt.toISOString(), maxAttempts],
      );
      const id = res.rows[0]?.id ?? null;
      return { id, created: id !== null };
    },

    async claimDue(claimOptions = {}) {
      const limit = claimOptions.limit ?? 10;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("limit must be >= 1");
      const at = now();
      const lockedUntil = new Date(at.getTime() + leaseMs);
      return client.transaction(async (tx) => {
        // A job whose lease expired with no attempts left was abandoned by a crashed worker.
        await tx.query(
          `UPDATE jobs SET status = 'failed', locked_until = NULL, updated_at = clock_timestamp(),
             last_error = COALESCE(last_error, 'lease expired')
           WHERE status = 'running' AND locked_until <= $1::timestamptz AND attempts >= max_attempts`,
          [at.toISOString()],
        );
        const res = await tx.query<JobRow>(
          `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_until = $2::timestamptz,
             updated_at = clock_timestamp()
           WHERE id IN (
             SELECT id FROM jobs
             WHERE ($4::text IS NULL OR queue = $4)
               AND run_at <= $1::timestamptz
               AND attempts < max_attempts
               AND (status = 'pending' OR (status = 'running' AND locked_until <= $1::timestamptz))
             ORDER BY run_at, id
             LIMIT $3
             FOR UPDATE SKIP LOCKED
           )
           RETURNING ${COLUMNS}`,
          [at.toISOString(), lockedUntil.toISOString(), limit, claimOptions.queue ?? null],
        );
        return res.rows.map(toJob).sort((a, b) => a.runAt.getTime() - b.runAt.getTime() || Number(a.id) - Number(b.id));
      });
    },

    async complete(id) {
      const res = await client.query(
        `UPDATE jobs SET status = 'done', locked_until = NULL, updated_at = clock_timestamp()
         WHERE id = $1::bigint AND status = 'running' RETURNING id`,
        [id],
      );
      return res.rows.length === 1;
    },

    async fail(id, error, failOptions = {}) {
      const retryAt = failOptions.retryAt ?? now();
      assertDate(retryAt, "retryAt");
      const res = await client.query<{ status: "pending" | "failed" }>(
        `UPDATE jobs SET
           status = CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END,
           run_at = CASE WHEN attempts < max_attempts THEN $3::timestamptz ELSE run_at END,
           locked_until = NULL, last_error = $2, updated_at = clock_timestamp()
         WHERE id = $1::bigint AND status = 'running' RETURNING status`,
        [id, error.slice(0, MAX_ERROR_LENGTH), retryAt.toISOString()],
      );
      return res.rows[0]?.status ?? null;
    },

    async cancelByKey(dedupeKey) {
      const res = await client.query(
        `UPDATE jobs SET status = 'cancelled', locked_until = NULL, updated_at = clock_timestamp()
         WHERE dedupe_key = $1 AND status IN ('pending', 'running') RETURNING id`,
        [dedupeKey],
      );
      return res.rows.length === 1;
    },

    async cancelByKeyPrefix(prefix) {
      if (prefix === "") throw new TypeError("prefix is required");
      const res = await client.query(
        `UPDATE jobs SET status = 'cancelled', locked_until = NULL, updated_at = clock_timestamp()
         WHERE left(dedupe_key, length($1)) = $1 AND status IN ('pending', 'running') RETURNING id`,
        [prefix],
      );
      return res.rows.length;
    },

    async getByKey(dedupeKey) {
      const res = await client.query<JobRow>(`SELECT ${COLUMNS} FROM jobs WHERE dedupe_key = $1`, [dedupeKey]);
      return res.rows[0] === undefined ? undefined : toJob(res.rows[0]);
    },
  };
}
