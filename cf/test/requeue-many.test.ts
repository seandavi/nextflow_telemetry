import { expect, it } from "vitest";
import { post, resetDb, sql } from "./support";

// A requeue must not bind an id per job; 150 dead letters cross the old DO SQLite cap of 100.
it("requeues more than 100 dead-lettered jobs", async () => {
  await resetDb();
  await sql(`insert into workflows (workflow_id, version, repository_url, revision) values ('wf', '1', 'u', 'r')`);
  await sql(`insert into runs (run_name, status, completed_at) values ('r-dead', 'failed', now())`);
  await sql(`insert into samples (sample_id) select 's' || i from generate_series(0, 149) i`);
  await sql(
    `insert into jobs (sample_id, workflow_pk, workflow_id, workflow_version, status, run_name, retry_count, failed_at, failure_reason)
     select 's' || i, (select id from workflows), 'wf', '1', 'failed', 'r-dead', 3, now(), 'boom' from generate_series(0, 149) i`,
  );
  await sql(
    `insert into dead_letter (job_id, sample_id, workflow_id, workflow_version, reason)
     select id, sample_id, 'wf', '1', 'boom' from jobs`,
  );
  const res = await post("/api/admin/requeue-dead-letter", {});
  expect(await res.json()).toEqual({ requeued: 150 });
  expect((await sql(`select count(*)::int as n from jobs where status = 'pending' and run_name is null`))[0].n).toBe(150);
  expect((await sql(`select count(*)::int as n from dead_letter where resolved_at is null`))[0].n).toBe(0);
});
