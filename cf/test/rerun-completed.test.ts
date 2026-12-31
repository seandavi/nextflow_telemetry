import { expect, it } from "vitest";
import { post, resetDb, sql } from "./support";

it("returns only the named completed jobs to pending", async () => {
  await resetDb();
  await sql(`insert into workflows (workflow_id, version, repository_url, revision) values ('wf', '1', 'u', 'r')`);
  await sql(`insert into runs (run_name, status, completed_at) values ('r1', 'completed', now())`);
  await sql(`insert into samples (sample_id) values ('a'), ('b'), ('c')`);
  await sql(
    `insert into jobs (sample_id, workflow_pk, workflow_id, workflow_version, status, run_name, retry_count, completed_at)
     select s, (select id from workflows), 'wf', '1', st, 'r1', 2, case when st = 'completed' then now() end
       from (values ('a', 'completed'), ('b', 'completed'), ('c', 'running')) v(s, st)`,
  );
  const id = Object.fromEntries((await sql(`select sample_id, id from jobs`)).map((r) => [r.sample_id, r.id]));

  // a is asked for and completed; b isn't asked for; c is running; 999999 doesn't exist.
  const res = await post("/api/admin/rerun-completed", { job_ids: [id.a, id.c, 999999] });
  expect(await res.json()).toEqual({ requeued: [id.a] });
  expect(await sql(`select sample_id, status, run_name, retry_count, completed_at is null as cleared from jobs order by 1`)).toEqual([
    { sample_id: "a", status: "pending", run_name: null, retry_count: 0, cleared: true },
    { sample_id: "b", status: "completed", run_name: "r1", retry_count: 2, cleared: false },
    { sample_id: "c", status: "running", run_name: "r1", retry_count: 2, cleared: true },
  ]);

  // a claim takes the job again
  const batch = await post("/api/dispatch/batch", { client_id: "x", batch_size: 5, workflow_id: "wf" });
  expect(batch.status).toBe(200);
  expect((await sql(`select status from jobs where sample_id = 'a'`))[0].status).toBe("claimed");
});

it.each([{}, { job_ids: [] }, { job_ids: ["1"] }, { job_ids: [1], workflow_pk: 7 }])("refuses %j", async (body) => {
  expect((await post("/api/admin/rerun-completed", body)).status).toBe(422);
});
