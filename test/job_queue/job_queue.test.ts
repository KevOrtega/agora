import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import type { PGlite } from "@electric-sql/pglite";
import { createJobQueue } from "../../src/modules/job_queue/index.js";
import type { JobQueue } from "../../src/modules/job_queue/index.js";
import { freshDb } from "../database/helpers.js";
import { createClient } from "../database/pglite_client.js";

// PGlite is single-connection: FOR UPDATE SKIP LOCKED is exercised for syntax and sequential
// semantics only; concurrent workers cannot be reproduced here.
const T0 = new Date("2030-01-01T00:00:00.000Z");
const minutes = (n: number): number => n * 60_000;

let db: PGlite;
let clock: Date;
let queue: JobQueue;

beforeEach(async () => {
  db = await freshDb();
  clock = new Date(T0);
  queue = createJobQueue(createClient(db), { now: () => clock, leaseMs: minutes(5) });
});
afterEach(async () => { await db.close(); });

const at = (offsetMinutes: number): Date => new Date(T0.getTime() + minutes(offsetMinutes));
const advance = (m: number): void => { clock = new Date(clock.getTime() + minutes(m)); };

describe("job queue", () => {
  it("claims only due jobs, in run_at order, and counts the attempt", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "late", runAt: at(10) });
    await queue.schedule({ queue: "q", dedupeKey: "second", runAt: at(2) });
    await queue.schedule({ queue: "q", dedupeKey: "first", runAt: at(1) });
    expect(await queue.claimDue()).toEqual([]);
    advance(5);
    const claimed = await queue.claimDue();
    expect(claimed.map((j) => j.dedupeKey)).toEqual(["first", "second"]);
    expect(claimed.every((j) => j.status === "running" && j.attempts === 1)).toBe(true);
    expect(await queue.claimDue()).toEqual([]); // already leased
  });

  it("filters by queue and respects the limit", async () => {
    await queue.schedule({ queue: "a", dedupeKey: "a1", runAt: at(0) });
    await queue.schedule({ queue: "b", dedupeKey: "b1", runAt: at(0) });
    await queue.schedule({ queue: "b", dedupeKey: "b2", runAt: at(0) });
    expect((await queue.claimDue({ queue: "b", limit: 1 })).map((j) => j.dedupeKey)).toEqual(["b1"]);
  });

  it("scheduling the same key twice creates one job and leaves the first untouched", async () => {
    const first = await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(5), payload: { n: 1 } });
    const second = await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(50), payload: { n: 2 } });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: null, created: false });
    const job = await queue.getByKey("k");
    expect(job?.runAt).toEqual(at(5));
    expect(job?.payload).toEqual({ n: 1 });
  });

  it("does not recreate a done job with the same key", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0) });
    const [job] = await queue.claimDue();
    expect(await queue.complete(job!.id)).toBe(true);
    expect((await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0) })).created).toBe(false);
    expect(await queue.claimDue()).toEqual([]);
    expect(await queue.complete(job!.id)).toBe(false); // completing twice is a no-op
  });

  it("retries a failed job until max attempts, then marks it failed", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0), maxAttempts: 2 });
    const [first] = await queue.claimDue();
    expect(await queue.fail(first!.id, "boom")).toBe("pending");
    const [second] = await queue.claimDue();
    expect(second?.attempts).toBe(2);
    expect(await queue.fail(second!.id, "boom again")).toBe("failed");
    expect(await queue.claimDue()).toEqual([]);
    const job = await queue.getByKey("k");
    expect(job).toMatchObject({ status: "failed", attempts: 2, lastError: "boom again" });
    expect(await queue.fail(second!.id, "late")).toBeNull();
  });

  it("delays the retry when retryAt is given", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0) });
    const [job] = await queue.claimDue();
    await queue.fail(job!.id, "boom", { retryAt: at(10) });
    expect(await queue.claimDue()).toEqual([]);
    advance(10);
    expect(await queue.claimDue()).toHaveLength(1);
  });

  it("takes over a job whose lease expired, and fails it once attempts run out", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0), maxAttempts: 2 });
    expect(await queue.claimDue()).toHaveLength(1);
    advance(4);
    expect(await queue.claimDue()).toEqual([]);
    advance(2); // lease (5 min) expired
    expect(await queue.claimDue()).toHaveLength(1); // attempt 2
    advance(6);
    expect(await queue.claimDue()).toEqual([]);
    expect(await queue.getByKey("k")).toMatchObject({ status: "failed", lastError: "lease expired" });
  });

  it("cancels by key and by prefix; a cancelled key can be scheduled again", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "grp:1", runAt: at(0) });
    await queue.schedule({ queue: "q", dedupeKey: "grp:2", runAt: at(0) });
    await queue.schedule({ queue: "q", dedupeKey: "other:1", runAt: at(0) });
    expect(await queue.cancelByKey("grp:1")).toBe(true);
    expect(await queue.cancelByKey("grp:1")).toBe(false);
    expect(await queue.cancelByKey("missing")).toBe(false);
    expect(await queue.cancelByKeyPrefix("grp:")).toBe(1);
    expect((await queue.claimDue()).map((j) => j.dedupeKey)).toEqual(["other:1"]);
    const again = await queue.schedule({ queue: "q", dedupeKey: "grp:1", runAt: at(1) });
    expect(again.created).toBe(true);
    expect(await queue.getByKey("grp:1")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("a job cancelled while running cannot be completed or failed", async () => {
    await queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0) });
    const [job] = await queue.claimDue();
    expect(await queue.cancelByKey("k")).toBe(true);
    expect(await queue.complete(job!.id)).toBe(false);
    expect(await queue.fail(job!.id, "x")).toBeNull();
    expect((await queue.getByKey("k"))?.status).toBe("cancelled");
  });

  it("rejects invalid input", async () => {
    await expect(queue.schedule({ queue: "", dedupeKey: "k", runAt: at(0) })).rejects.toThrow(TypeError);
    await expect(queue.schedule({ queue: "q", dedupeKey: "", runAt: at(0) })).rejects.toThrow(TypeError);
    await expect(queue.schedule({ queue: "q", dedupeKey: "k", runAt: new Date("nope") })).rejects.toThrow(TypeError);
    await expect(queue.schedule({ queue: "q", dedupeKey: "k", runAt: at(0), maxAttempts: 0 })).rejects.toThrow(TypeError);
    await expect(queue.claimDue({ limit: 0 })).rejects.toThrow(TypeError);
    await expect(queue.cancelByKeyPrefix("")).rejects.toThrow(TypeError);
  });
});
