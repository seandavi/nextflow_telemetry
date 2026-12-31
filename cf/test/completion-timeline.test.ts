/** GET /jobs/completion-timeline (#117): per-day completions and jobs left, on a real Postgres. */
import { beforeEach, describe, expect, it } from "vitest";
import { completionTimeline, type TimelineGroup } from "../src/completion-timeline";
import { CompletionTimeline } from "../src/schemas";
import { get, resetDb, sql } from "./support";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-12-23T15:00:00Z");

const group = (g: Partial<TimelineGroup>): TimelineGroup => ({
  status: "pending", created_ago: 0, closed_ago: null, n: 1, last_24h: 0, prior_24h: 0, last_7d: 0, oldest_pending_at: null, ...g,
});

describe("completionTimeline", () => {
  it("rebuilds the days backwards from the current counts", () => {
    const t = completionTimeline(
      [
        group({ status: "completed", created_ago: 3, closed_ago: 3, n: 10 }), // closed before the window
        group({ status: "completed", created_ago: 3, closed_ago: 1, n: 4 }),
        group({ status: "completed", created_ago: 3, closed_ago: 0, n: 2 }),
        group({ status: "failed", created_ago: 3, closed_ago: 1 }),
        group({ status: "running", created_ago: 3 }),
        group({ status: "pending", created_ago: 1, n: 5, oldest_pending_at: "2026-12-22T01:00:00Z" }),
      ],
      NOW,
      3,
    );
    expect(t).toMatchObject({ total: 23, completed: 16, failed: 1, pending: 5, in_flight: 1, oldest_pending_at: "2026-12-22T01:00:00.000Z" });
    expect(t.rows).toEqual([
      { bucket_start: "2026-12-21T00:00:00.000Z", completed: 0, cumulative_completed: 10, remaining: 8 },
      { bucket_start: "2026-12-22T00:00:00.000Z", completed: 4, cumulative_completed: 14, remaining: 8 }, // 5 closed, 5 created
      { bucket_start: "2026-12-23T00:00:00.000Z", completed: 2, cumulative_completed: 16, remaining: 6 },
    ]);
  });

  it("counts a row stamped after `now` as today", () => {
    const t = completionTimeline([group({ status: "completed", created_ago: -1, closed_ago: -1 })], NOW, 2);
    expect(t.rows.map((r) => r.completed)).toEqual([0, 1]);
  });
});

describe("GET /jobs/completion-timeline", () => {
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  let n = 0;

  async function workflow(id: string, status = "active"): Promise<number> {
    const rows = await sql(
      `insert into workflows (workflow_id, version, repository_url, revision, status, sample_key)
       values ($1, '1', 'u', 'r', $2, 'sample_id') returning id`,
      [id, status],
    );
    return rows[0].id;
  }

  /** One job with the timestamps given as ms ago. */
  async function job(pk: number, status: string, createdAgo: number, closedAgo: number | null = null) {
    const id = `ct${n++}`;
    await sql(`insert into samples (sample_id) values ($1)`, [id]);
    if (status !== "pending") await sql(`insert into runs (run_name, status) values ($1, 'running')`, [id]);
    const closed = closedAgo === null ? null : at(closedAgo);
    await sql(
      `insert into jobs (sample_id, workflow_pk, workflow_id, workflow_version, status, run_name, created_at, completed_at, failed_at)
       values ($1, $2, 'ct', '1', $3, $4, $5, $6, $7)`,
      [id, pk, status, status === "pending" ? null : id, at(createdAgo), status === "completed" ? closed : null, status === "failed" ? closed : null],
    );
  }

  beforeEach(resetDb);

  it("counts the active versions' jobs per day and per rolling window", async () => {
    const pk = await workflow("ct");
    const old = 60 * DAY;
    await job(pk, "completed", old, HOUR);
    await job(pk, "completed", old, 30 * HOUR);
    await job(pk, "completed", old, 31 * HOUR);
    await job(pk, "completed", old, 5 * DAY);
    await job(pk, "completed", old, 50 * DAY); // before the window
    await job(pk, "failed", old, 3 * DAY);
    await job(pk, "running", old);
    await job(pk, "pending", 40 * DAY);
    await job(pk, "pending", 2 * DAY);
    await job(await workflow("off", "paused"), "completed", old, HOUR);

    const res = await get("/api/jobs/completion-timeline");
    expect(res.status).toBe(200);
    const t = CompletionTimeline.parse(await res.json());
    expect(t).toMatchObject({
      window_days: 30, total: 9, completed: 5, failed: 1, pending: 2, in_flight: 1,
      completed_last_24h: 1, completed_prior_24h: 2, completed_last_7d: 4,
    });
    expect(Date.now() - Date.parse(t.oldest_pending_at!)).toBeGreaterThan(39 * DAY);
    expect(t.rows).toHaveLength(30);
    expect(t.rows[0]).toMatchObject({ completed: 0, cumulative_completed: 1, remaining: 7 });
    expect(t.rows.at(-1)).toMatchObject({ cumulative_completed: 5, remaining: 3 });
    expect(t.rows.reduce((a, r) => a + r.completed, 0)).toBe(4);
  });

  it("answers with empty days when there are no jobs, and checks its parameters", async () => {
    const t = (await (await get("/jobs/completion-timeline?window_days=3&bucket=day")).json()) as any;
    expect(t).toMatchObject({ total: 0, pending: 0, oldest_pending_at: null });
    expect(t.rows.map((r: any) => [r.completed, r.remaining])).toEqual([[0, 0], [0, 0], [0, 0]]);
    expect((await get("/jobs/completion-timeline?bucket=hour")).status).toBe(422);
    for (const [q, days] of [["9999", 365], ["0", 1], ["x", 30], ["", 30]] as const) {
      expect(((await (await get(`/jobs/completion-timeline?window_days=${q}`)).json()) as any).window_days, q).toBe(days);
    }
  });
});
