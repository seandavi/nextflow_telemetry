/**
 * API Worker — the v1 wire protocol, unchanged.
 *
 * Every path, method, status code and payload shape below is what
 * `nextflow_telemetry` v1 served, because the things calling them (nf-client,
 * the SLURM run wrapper, Nextflow's `-with-weblog` reporter, the dashboard)
 * are the expensive things to change. Only what happens behind the endpoint is
 * different: ControlDO instead of Postgres, DO alarms instead of cron sweepers,
 * R2 instead of blob columns.
 *
 * v1 mounted most routers under /api and kept /telemetry and /health at the
 * root, so the whole router is mounted at both prefixes here.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { ControlDO } from "./control-do";
import { RunDO } from "./run-do";
import { SinkDO, type TelemetryEnvelope } from "./sink-do";
import { control, runDo, sink, type Env } from "./types";
import { gzip } from "./util";
import { describeRoute, openAPIRouteHandler, resolver } from "hono-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { z } from "zod";
import { Client } from "pg";
import * as S from "./schemas";

export { ControlDO, RunDO, SinkDO };
export { api };

const NEXTFLOW_LOG_MAX = 16 * 1024 * 1024;
const WRAPPER_LOG_MAX = 4 * 1024 * 1024;
const TASK_LOG_MAX = 5 * 1024 * 1024;
const VALID_LOG_TYPES = new Set(["command_sh", "command_out", "command_err"]);

/** Everything this service writes to R2. Reset clears these and nothing else. */
const R2_PREFIXES = [
  "ledger/",
  "telemetry/",
  "archive/",
  "snapshots/",
  "nextflow-logs/",
  "task-logs/",
  "exports/",
];

/** Fails closed: only the exact string "true" enables the reset route. */
export function resetAllowed(env: Pick<Env, "ALLOW_RESET">): boolean {
  return env.ALLOW_RESET === "true";
}

const api = new Hono<{ Bindings: Env }>();

// ====================================================================
// dispatch
// ====================================================================

api.post("/dispatch/batch", describeRoute({ summary: "Claim a batch of pending jobs and mint a run", tags: ["dispatch"], requestBody: { content: { "application/json": { schema: resolver(S.ClaimRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.ClaimedBatch) } } }, "204": { description: "Nothing pending for the requested workflows" } } }), async (c) => {
  const body = await json(c);
  const limit = clamp(num(body.limit, 50), 1, 500);
  // Split comma-joined ids the way dispatchability does, so a daemon sending
  // ["a,b"] claims a and b instead of nothing (#250).
  const workflowIds = body.workflow_id == null ? null : ([] as string[]).concat(body.workflow_id)
    .flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);

  const batch = await control(c.env).claimBatch(limit, workflowIds, body.workflow_version ?? null);
  if (!batch) return c.body(null, 204);

  // The claim TTL is a timer on the run itself, not a row for a sweeper to
  // find later. Unconfirmed claims expire on their own.
  await runDo(c.env, batch.run_name).arm(batch.run_name, "claim", mins(c.env.CLAIM_TTL_MINUTES, 5));
  return c.json(batch);
});

api.post("/dispatch/submitted", describeRoute({ summary: "Confirm the run was handed to the executor", tags: ["dispatch"], requestBody: { content: { "application/json": { schema: resolver(S.SubmittedRequest) } } }, responses: { "200": { description: "OK" } } }), async (c) => {
  const body = await json(c);
  const runName = String(body.run_name ?? "");
  const ok = await control(c.env).markSubmitted(runName, body.executor_job_id ?? null);
  if (!ok) return c.json({ detail: `No claimed run with name '${runName}' found` }, 404);

  // Queue wait is unbounded in practice (maintenance reservations park jobs for
  // the better part of a day), so this deadline is a backstop, not a policy.
  await runDo(c.env, runName).arm(runName, "backstop", hours(c.env.SUBMIT_BACKSTOP_HOURS, 48));
  return c.json({ run_name: runName, status: "submitted" });
});

api.post("/dispatch/requeue-expired", describeRoute({ summary: "Deprecated no-op: claim expiry is a per-run timer now", tags: ["dispatch"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  c.header("Link", '</docs/v2.md#claim-ttl>; rel="deprecation"');
  return c.json({ requeued_runs: 0 });
});

// ====================================================================
// telemetry (Nextflow weblog) — intentionally unauthenticated: the weblog
// reporter has no way to send a bearer token.
// ====================================================================

/** Fails safe to full mode: only the exact string "sink-only" turns ControlDO and RunDO off for events. */
export function sinkOnly(env: Pick<Env, "MODE">): boolean {
  return env.MODE === "sink-only";
}

api.post("/telemetry", describeRoute({ summary: "Nextflow weblog event (unauthenticated: the reporter cannot send headers)", tags: ["telemetry"], responses: { "200": { description: "OK" } } }), async (c) => {
  const body = await json(c);
  stripZoneIds(body?.metadata);

  const runName = String(body.runName ?? body.run_name ?? "");
  const event = String(body.event ?? "");
  const trace = body.trace && typeof body.trace === "object" ? body.trace : null;
  // The pipeline tags every process with a bare "${meta.sample}"; the
  // historical "sample_id:run_name" form is tolerated by taking the head.
  const sampleId = trace?.tag ? String(trace.tag).split(":")[0] : null;
  if (!sinkOnly(c.env)) {
    const ctl = control(c.env);

    if (event === "started") {
      await ctl.markRunning(runName, body.runId ?? body.run_id ?? null);
    } else if (
      event === "process_completed" &&
      sampleId &&
      String(trace?.process ?? "").endsWith("MARK_COMPLETE") &&
      trace?.status === "COMPLETED"
    ) {
      // Marked complete the moment the sentinel lands, not at run close, so
      // dashboards move in real time.
      await ctl.completeSample(runName, sampleId);
    }
    if (event === "process_completed" && trace) await ctl.recordTask(runName, sampleId, trace);
    if (event === "completed") {
      // Nextflow sends `completed` for failed runs too; success and the reason
      // are in metadata.workflow.
      const wf = body.metadata?.workflow;
      const failed = wf?.success === false;
      const why = failed ? String(wf?.errorMessage ?? wf?.errorReport ?? "nextflow reported success=false").slice(0, 1000) : null;
      await ctl.closeRun(runName, failed ? "failed" : "completed", why);
      await runDo(c.env, runName).finalize();
    }
  }

  await sink(c.env).write({
    run_name: runName,
    event,
    utc_time: body.utcTime ?? body.timestamp ?? null,
    source: "weblog",
    run_id: body.runId ?? null,
    sample_id: sampleId,
    process: trace?.process ?? null,
    payload: body,
  } satisfies TelemetryEnvelope);

  return c.json(body);
});

// ====================================================================
// run lifecycle events (wrapper / pipeline hooks / daemon)
// ====================================================================

api.post("/runs/:run_name/event", describeRoute({ summary: "Run-lifecycle event from the SLURM wrapper (multipart; unauthenticated)", tags: ["runs"], responses: { "201": { description: "OK", content: { "application/json": { schema: resolver(S.RunEventAccepted) } } } } }), async (c) => {
  const runName = c.req.param("run_name");
  const form = await c.req.formData().catch(() => null);
  if (!form) return c.json({ detail: "expected multipart form data" }, 422);

  let ev: any;
  try {
    ev = JSON.parse(String(form.get("event") ?? ""));
  } catch (e) {
    return c.json({ detail: `event field is not valid JSON: ${e}` }, 422);
  }
  if (!ev?.type) return c.json({ detail: "event.type is required" }, 422);

  const nextflowLog: unknown = form.get("nextflow_log");
  const wrapperLog: unknown = form.get("wrapper_output_log");
  const attachments = [nextflowLog, wrapperLog].filter((f): f is File => f instanceof File);

  if (attachments.length && ev.type !== "wrapper_exited") {
    return c.json(
      { detail: `log attachments are only valid on wrapper_exited events; received type=${ev.type}.` },
      422,
    );
  }
  const live = !sinkOnly(c.env);
  if (live && attachments.length && (await control(c.env).getRunStatus(runName)) === null) {
    return c.json({ detail: `No run '${runName}'; refusing to store attachments as orphan.` }, 404);
  }
  if (nextflowLog instanceof File && nextflowLog.size > NEXTFLOW_LOG_MAX) {
    return c.json({ detail: `nextflow_log exceeds ${NEXTFLOW_LOG_MAX} byte limit.` }, 413);
  }
  if (wrapperLog instanceof File && wrapperLog.size > WRAPPER_LOG_MAX) {
    return c.json({ detail: `wrapper_output_log exceeds ${WRAPPER_LOG_MAX} byte limit.` }, 413);
  }

  const now = new Date().toISOString();
  let logUploaded = false;
  let wrapperUploaded = false;
  if (nextflowLog instanceof File) {
    await c.env.STORE.put(`nextflow-logs/${runName}/nextflow.log`, await nextflowLog.arrayBuffer());
    if (live) await control(c.env).markLogUploaded(runName, now);
    logUploaded = true;
  }
  if (wrapperLog instanceof File) {
    await c.env.STORE.put(`nextflow-logs/${runName}/wrapper_output.log`, await wrapperLog.arrayBuffer());
    wrapperUploaded = true;
  }

  if (live) {
    const ctl = control(c.env);
    await ctl.applyRunEvent(runName, ev, now);

    if (ev.type === "heartbeat" || ev.type === "wrapper_started") {
      // Any sign of life pushes the liveness deadline out. Nothing else needs to
      // happen: the absence of this call is what eventually closes the run.
      await runDo(c.env, runName).heartbeat(runName, mins(c.env.LIVENESS_MINUTES, 10));
    } else if (ev.type === "wrapper_exited") {
      // The driver is gone and we know its exit status — no reason to wait out
      // the liveness window. closeRun is idempotent, so a `completed` weblog
      // that already closed this run wins and this is a no-op.
      await ctl.closeRun(
        runName,
        ev.exit_code === 0 ? "completed" : "failed",
        ev.exit_code === 0 ? null : `wrapper exited ${ev.exit_code}`,
      );
      await runDo(c.env, runName).finalize();
    }
  }

  await sink(c.env).write({
    run_name: runName,
    event: `run_${ev.type}`,
    utc_time: ev.utc_time ?? null,
    source: "run_event",
    ...(logUploaded ? { nextflow_log_uploaded: true as const } : {}),
    payload: ev,
  } satisfies TelemetryEnvelope);

  return c.json(
    {
      run_name: runName,
      type: ev.type,
      nextflow_log_uploaded: logUploaded,
      wrapper_output_log_uploaded: wrapperUploaded,
    },
    201,
  );
});

api.get("/runs", describeRoute({ summary: "List runs, newest claim first", tags: ["runs"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RunList) } } } } }), async (c) => {
  const limit = clamp(num(c.req.query("limit"), 50), 1, 500);
  const offset = Math.max(0, num(c.req.query("offset"), 0));
  const res = await control(c.env).listRuns({
    status: c.req.query("status") ?? null,
    workflow_id: c.req.query("workflow_id") ?? null,
    limit,
    offset,
  });
  return c.json({ ...res, limit, offset });
});

api.get("/runs/:run_name", describeRoute({ summary: "One run with job counts, classification and log availability", tags: ["runs"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RunDetail) } } }, "404": { description: "Unknown run" } } }), async (c) => {
  const runName = c.req.param("run_name");
  const row = (await control(c.env).getRun(runName)) as Record<string, unknown> | null;
  if (!row) return c.json({ detail: `No workflow run with name '${runName}'` }, 404);
  const logs = await c.env.STORE.list({ prefix: `nextflow-logs/${runName}/` });
  return c.json({
    ...row,
    nextflow_log_available: logs.objects.some((o) => o.key.endsWith("/nextflow.log")),
    wrapper_output_log_available: logs.objects.some((o) => o.key.endsWith("/wrapper_output.log")),
  });
});

// ====================================================================
// samples
// ====================================================================

api.post("/samples", describeRoute({ summary: "Register (upsert) a sample, optionally into a collection", tags: ["samples"], requestBody: { content: { "application/json": { schema: resolver(S.RegisterSampleRequest) } } }, responses: { "201": { description: "OK", content: { "application/json": { schema: resolver(S.Sample) } } } } }), async (c) => {
  const body = await json(c);
  if (!body.sample_id || !body.ncbi_accession) {
    return c.json({ detail: "sample_id and ncbi_accession are required" }, 422);
  }
  return c.json(await control(c.env).registerSample(body), 201);
});

api.get("/samples", describeRoute({ summary: "List samples with search and collection filters", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.SampleList) } } } } }), async (c) => {
  const limit = clamp(num(c.req.query("limit"), 100), 1, 1000);
  const offset = Math.max(0, num(c.req.query("offset"), 0));
  const res = await control(c.env).listSamples({
    limit,
    offset,
    search: c.req.query("search") ?? null,
    collection: c.req.query("collection") ?? null,
  });
  return c.json({ ...res, limit, offset });
});

api.get("/samples/facets/collections", describeRoute({ summary: "Per-collection sample counts over the whole catalog", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CollectionFacets) } } } } }), async (c) => c.json(await control(c.env).collectionFacets()));

api.get("/samples/by-srr/:srr", describeRoute({ summary: "Look up the sample containing an SRR accession", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Sample) } } }, "404": { description: "No sample has that SRR" } } }), async (c) => {
  const row = await control(c.env).getSampleBySrr(c.req.param("srr"));
  return row ? c.json(row) : c.json({ detail: `No sample found with SRR '${c.req.param("srr")}'` }, 404);
});

api.get("/samples/by-biosample/:biosample_id", describeRoute({ summary: "Samples annotated with a BioSample id", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Sample)) } } } } }), async (c) =>
  c.json(await control(c.env).getSamplesByBiosample(c.req.param("biosample_id"))),
);

api.get("/samples/:sample_id", describeRoute({ summary: "One sample by content address", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Sample) } } }, "404": { description: "Unknown sample" } } }), async (c) => {
  const row = await control(c.env).getSample(c.req.param("sample_id"));
  return row ? c.json(row) : c.json({ detail: `Sample '${c.req.param("sample_id")}' not found` }, 404);
});

// ====================================================================
// workflows
// ====================================================================

api.post("/workflows", describeRoute({ summary: "Register (upsert) a workflow version", tags: ["workflows"], requestBody: { content: { "application/json": { schema: resolver(S.RegisterWorkflowRequest) } } }, responses: { "201": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } }, "409": { description: "The version is already registered with different params" } } }), async (c) => {
  const body = await json(c);
  for (const k of ["workflow_id", "version", "repository_url", "revision"]) {
    if (!body[k]) return c.json({ detail: `${k} is required` }, 422);
  }
  if (!S.WorkflowParams.optional().safeParse(body.params).success) {
    return c.json({ detail: "params must be an object of string, number or boolean values" }, 422);
  }
  if (!S.WorkflowCollections.nullish().safeParse(body.collections).success) {
    return c.json({ detail: "collections must be a non-empty array of collection ids, or null" }, 422);
  }
  const { workflow, conflict } = await control(c.env).registerWorkflow(body);
  if (conflict) {
    return c.json(
      {
        detail:
          `${body.workflow_id} ${body.version} is registered with params ${JSON.stringify(workflow.params)}; ` +
          "params are the output contract, so register a new version to change them (ADR-0004)",
      },
      409,
    );
  }
  return c.json(workflow, 201);
});

api.get("/workflows", describeRoute({ summary: "List workflow versions", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Workflow)) } } } } }), async (c) => c.json(await control(c.env).listWorkflows(c.req.query("status") ?? null)));

api.get("/workflows/:pk{[0-9]+}", describeRoute({ summary: "One workflow version by pk", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } }, "404": { description: "Unknown workflow" } } }), async (c) => {
  const row = await control(c.env).getWorkflow(Number(c.req.param("pk")));
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.patch("/workflows/:pk{[0-9]+}/status", describeRoute({ summary: "Pause, resume or retire a version; in-flight runs finish", tags: ["workflows"], requestBody: { content: { "application/json": { schema: resolver(S.WorkflowStatusRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } } } }), async (c) => {
  const { status } = await json(c);
  if (!["active", "paused", "retired"].includes(status)) {
    return c.json({ detail: "status must be one of: active, paused, retired" }, 422);
  }
  const row = await control(c.env).updateWorkflowStatus(Number(c.req.param("pk")), status);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.patch("/workflows/:pk{[0-9]+}/revision", describeRoute({ summary: "Move the git revision without forcing reprocessing (ADR-0004)", tags: ["workflows"], requestBody: { content: { "application/json": { schema: resolver(S.WorkflowRevisionRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } } } }), async (c) => {
  const { revision } = await json(c);
  if (!revision) return c.json({ detail: "revision is required" }, 422);
  const row = await control(c.env).updateWorkflowRevision(Number(c.req.param("pk")), revision);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.get("/workflows/:pk{[0-9]+}/job-summary", describeRoute({ summary: "Job counts by status, from the trigger-maintained job_counts table", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.JobSummary) } } } } }), async (c) => {
  const row = await control(c.env).jobSummary(Number(c.req.param("pk")));
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.get("/workflows/:pk{[0-9]+}/jobs", describeRoute({ summary: "A registration's jobs in id order, keyset-paged (?status=&after=<job_id>&limit=)", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.JobList) } } }, "404": { description: "Unknown workflow" } } }), async (c) => {
  const pk = Number(c.req.param("pk"));
  if (!(await control(c.env).getWorkflow(pk))) return notFoundWorkflow(c);
  const limit = clamp(num(c.req.query("limit"), 1000), 1, 5000);
  const after = Math.max(0, num(c.req.query("after"), 0));
  const items = await control(c.env).listJobs(pk, { status: c.req.query("status") ?? null, after, limit });
  return c.json({ items, after, limit });
});

// ====================================================================
// task logs — blobs live in R2, never in the control plane
// ====================================================================

api.post("/task-logs", describeRoute({ summary: "Upload one task log file (multipart) to R2", tags: ["task-logs"], responses: { "201": { description: "OK" } } }), async (c) => {
  const form = await c.req.formData().catch(() => null);
  if (!form) return c.json({ detail: "expected multipart form data" }, 422);
  const runName = String(form.get("run_name") ?? "");
  // Ad-hoc Nextflow runs stringify params.run_name=null; never file logs under it.
  if (!runName || runName === "null") return c.json({ detail: "run_name is required" }, 400);
  const logType = String(form.get("log_type") ?? "");
  const content: unknown = form.get("content");
  if (!VALID_LOG_TYPES.has(logType)) {
    return c.json({ detail: `log_type must be one of: ${[...VALID_LOG_TYPES].sort()}` }, 422);
  }
  if (!(content instanceof File)) return c.json({ detail: "content file is required" }, 422);
  if (content.size > TASK_LOG_MAX) return c.json({ detail: "Content exceeds size limit." }, 413);

  // Normalise to Nextflow's short work-dir hash (ab/cdef12) so it matches the
  // hash carried in trace events; the afterScript derives it from the full path.
  const taskHash = shortHash(String(form.get("task_hash") ?? ""));
  const text = (await content.text()).replaceAll("\x00", "");
  const uploadedAt = new Date().toISOString();
  const key = `task-logs/${runName}/${taskHash}/${logType}`;
  await c.env.STORE.put(key, text, { customMetadata: { uploaded_at: uploadedAt } });

  return c.json(
    { id: keyId(key), run_name: runName, task_hash: taskHash, log_type: logType, content: text, uploaded_at: uploadedAt },
    201,
  );
});

api.get("/task-logs/:run_name/:task_hash{.+}", describeRoute({ summary: "Task logs for one work-dir hash (ab/cdef12 form)", tags: ["task-logs"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.TaskLogs) } } } } }), async (c) => {
  const runName = c.req.param("run_name");
  const taskHash = c.req.param("task_hash");
  // v1 filed the run's .nextflow.log and wrapper output under the sentinel hash
  // "nextflow_log"; v2 keeps them under nextflow-logs/ (POST /runs/:run/event).
  const runLogs = taskHash === "nextflow_log";
  const prefix = runLogs ? `nextflow-logs/${runName}/` : `task-logs/${runName}/${taskHash}/`;
  const listed = await c.env.STORE.list({ prefix });
  const logs = [];
  for (const o of listed.objects.sort((a, b) => a.key.localeCompare(b.key))) {
    const obj = await c.env.STORE.get(o.key);
    if (!obj) continue;
    const name = o.key.split("/").pop()!;
    logs.push({
      id: keyId(o.key),
      run_name: runName,
      task_hash: taskHash,
      log_type: runLogs ? name.replace(/\.log$/, "_log") : name,
      content: await obj.text(),
      uploaded_at: obj.customMetadata?.uploaded_at ?? obj.uploaded.toISOString(),
    });
  }
  return c.json({ run_name: runName, task_hash: taskHash, logs });
});

// ====================================================================
// daemons
// ====================================================================

api.put("/daemons/heartbeat", describeRoute({ summary: "Daemon heartbeat; upserts the fleet row", tags: ["daemons"], requestBody: { content: { "application/json": { schema: resolver(S.DaemonHeartbeatRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Daemon) } } } } }), async (c) => c.json(await control(c.env).daemonHeartbeat(await json(c))));

api.get("/daemons", describeRoute({ summary: "List daemons (active = seen within 2 min)", tags: ["daemons"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Daemon)) } } } } }), async (c) =>
  c.json(await control(c.env).listDaemons(c.req.query("active_only") === "true")),
);
api.get("/daemons/", describeRoute({ summary: "Alias of /daemons", tags: ["daemons"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Daemon)) } } } } }), async (c) =>
  c.json(await control(c.env).listDaemons(c.req.query("active_only") === "true")),
);

api.delete("/daemons/:agent_id{.+}", describeRoute({ summary: "Remove a daemon row", tags: ["daemons"], responses: { "200": { description: "OK" } } }), async (c) => {
  const id = c.req.param("agent_id");
  const ok = await control(c.env).deleteDaemon(id);
  return ok ? c.json({ deleted: id }) : c.json({ detail: `Agent '${id}' not found` }, 404);
});

// ====================================================================
// cohorts (collections)
// ====================================================================

api.get("/cohorts", describeRoute({ summary: "List collections with sample counts", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Cohort)) } } } } }), async (c) => c.json(await control(c.env).listCohorts()));
api.get("/cohorts/leaderboard", describeRoute({ summary: "Completion progress per collection against active workflows", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Cohort)) } } } } }), async (c) => c.json(await control(c.env).leaderboard()));

api.get("/cohorts/:id/summary", describeRoute({ summary: "Job status breakdown for one collection", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CohortSummary) } } }, "404": { description: "Unknown cohort" } } }), async (c) => {
  const row = await control(c.env).cohortSummary(c.req.param("id"), {
    workflow_id: c.req.query("workflow_id") ?? null,
    workflow_version: c.req.query("workflow_version") ?? null,
    all_workflows: c.req.query("all_workflows") === "true",
  });
  return row ? c.json(row) : c.json({ detail: `Cohort '${c.req.param("id")}' not found.` }, 404);
});

api.get("/cohorts/:id/failures", describeRoute({ summary: "Historical tier: failed tasks for a (cohort, process), proxied to the catalog service; 501 when it is not configured or not answering", tags: ["cohorts"], responses: { "200": { description: "Proxied from CATALOG_URL" }, "501": { description: "Catalog not configured or not answering" } } }), (c) => historicalTier(c));

// ====================================================================
// metrics
// ====================================================================

api.get("/metrics/processes/running", describeRoute({ summary: "In-flight process counts from SinkDO", tags: ["metrics"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RunningProcesses) } } } } }), async (c) => {
  const [live, active] = await Promise.all([
    sink(c.env).runningProcesses(),
    control(c.env).activeRunCount(),
  ]);
  return c.json({ generated_at_utc: new Date().toISOString(), active_nf_runs: active, ...live });
});

// The analytical endpoints need per-task history, which lives as NDJSON on R2
// and is queried by the catalog service. Explicit 501 beats a silently empty
// response when it is not there — see cf/README.md "historical tier".
for (const p of ["summary", "retries", "resources-by-attempt", "failures", "failure-signatures", "tasks", "timeline"]) {
  api.get(`/metrics/processes/${p}`, describeRoute({ summary: `Historical tier (${p}): proxied to the catalog service; 501 when it is not configured or not answering`, tags: ["metrics"], responses: { "200": { description: "Proxied from CATALOG_URL" }, "501": { description: "Catalog not configured or not answering" } } }), (c) => historicalTier(c));
}

// ====================================================================
// admin
// ====================================================================

api.post("/admin/reconcile-jobs", describeRoute({ summary: "Create pending jobs for samples × active workflow versions", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => c.json({ jobs_created: await control(c.env).reconcileJobs() }));

api.post("/admin/reset-running", describeRoute({ summary: "Reset running/failed jobs of a workflow to pending (?workflow_pk=)", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => {
  const pk = num(c.req.query("workflow_pk"), NaN);
  if (Number.isNaN(pk)) return c.json({ detail: "workflow_pk is required" }, 422);
  return c.json({ reset: await control(c.env).resetJobsToPending(pk, ["running", "failed"]) });
});

api.post("/admin/close-run", describeRoute({ summary: "Force-close a run as completed and sweep its jobs", tags: ["admin"], requestBody: { content: { "application/json": { schema: resolver(S.CloseRunRequest) } } }, responses: { "200": { description: "OK" } } }), async (c) => {
  const runName = c.req.query("run_name") ?? (await json(c)).run_name;
  if (!runName) return c.json({ detail: "run_name is required" }, 422);
  const res = await control(c.env).closeRun(runName, "completed", null);
  if (!res) return c.json({ detail: `No workflow run with name '${runName}'` }, 404);
  await runDo(c.env, runName).finalize();
  return c.json({ run_name: runName, already_closed: res.already_closed, swept: res.swept });
});

// Both of these were cron-driven sweeps in v1. Expiry is a per-run timer now,
// so they have nothing to do — kept so existing crontabs and scripts don't 404.
api.post("/admin/expire-stale-runs", describeRoute({ summary: "Deprecated no-op: the submit backstop is a per-run timer", tags: ["admin"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  return c.json({ stale_runs_closed: 0, jobs_swept: 0 });
});

api.post("/admin/heartbeat-watchdog", describeRoute({ summary: "Deprecated no-op: liveness is a per-run timer", tags: ["admin"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  return c.json({
    checked_at: new Date().toISOString(),
    stale_after_minutes: 0,
    stale_runs_failed: 0,
    jobs_swept: 0,
    runs: [],
  });
});

api.post("/admin/requeue-dead-letter", describeRoute({ summary: "Return dead-lettered jobs to pending", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) =>
  c.json({ requeued: await control(c.env).requeueDeadLetter() }),
);

api.post("/admin/job-priority", describeRoute({
  summary: "Set the claim priority of a collection's pending jobs (higher is claimed first)",
  tags: ["admin"],
  requestBody: { content: { "application/json": { schema: resolver(S.JobPriorityRequest) } } },
  responses: {
    "200": { description: "OK", content: { "application/json": { schema: resolver(S.JobPriorityUpdated) } } },
    "404": { description: "Unknown collection or workflow" },
    "422": { description: "Invalid body" },
  },
}), async (c) => {
  const parsed = S.JobPriorityRequest.safeParse(await json(c));
  if (!parsed.success) {
    return c.json({ detail: "collection_id (non-empty string) and priority (integer) are required; workflow_pk is an integer or null" }, 422);
  }
  const { collection_id, priority, workflow_pk } = parsed.data;
  const pk = workflow_pk ?? null;
  const updated = await control(c.env).setJobPriority(collection_id, priority, pk);
  if (updated === null) {
    const what = pk === null ? `Collection '${collection_id}'` : `Collection '${collection_id}' or workflow ${pk}`;
    return c.json({ detail: `${what} not found` }, 404);
  }
  return c.json({ updated });
});

// Housekeeping the daily cron also does; exposed so an operator who just
// retired a version does not have to wait for it.
api.post("/admin/archive-retired", describeRoute({ summary: "Archive retired versions' jobs to R2 now instead of at the daily cron", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => {
  const pk = c.req.query("workflow_pk");
  return c.json(await control(c.env).archiveRetiredJobs(pk ? Number(pk) : undefined));
});

/**
 * Wipe every trace of state: all three Durable Object classes and the R2
 * prefixes. The teardown half of the dev loop — reset, re-migrate, test again.
 *
 * Guarded by an env flag as well as the bearer token, because the token is
 * shared with every other write route and a fat-fingered path should not be
 * able to empty the control plane. `resetAllowed` fails closed: anything other
 * than the exact string "true" refuses.
 */
api.post("/admin/reset", describeRoute({ summary: "Wipe all DO state and R2 prefixes. Requires ALLOW_RESET=true", tags: ["admin"], responses: { "200": { description: "OK" }, "403": { description: "ALLOW_RESET is not true" } } }), async (c) => {
  if (!resetAllowed(c.env)) {
    return c.json({ detail: "Reset is disabled here. Set ALLOW_RESET=true to enable it." }, 403);
  }
  const ctl = control(c.env);

  // Run names first: a RunDO is addressed by run_name, so once the rows are
  // gone there is nothing left to tell us which timers to cancel.
  const runs = await ctl.runNames();
  for (const name of runs) await runDo(c.env, name).finalize();

  const cleared = await ctl.reset();
  await sink(c.env).reset();

  let objects = 0;
  for (const prefix of R2_PREFIXES) {
    let cursor: string | undefined;
    do {
      const listed = await c.env.STORE.list({ prefix, cursor, limit: 1000 });
      if (listed.objects.length) {
        await c.env.STORE.delete(listed.objects.map((o) => o.key));
        objects += listed.objects.length;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  return c.json({ cleared, runs_finalized: runs.length, r2_objects_deleted: objects });
});

api.post("/admin/export", describeRoute({
  summary: "Consistent ControlDO export to R2 (exports/<id>/) with the event cursor, for the Postgres import (#376)",
  tags: ["admin"],
  responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.ExportManifest) } } } },
}), async (c) => {
  // Flush first: every event in R2 at or before flushed.key was applied to
  // ControlDO before the snapshot (each route awaits ControlDO before sink.write).
  const flushed = await sink(c.env).flush();
  const export_id = new Date().toISOString().replace(/[-:.]/g, "");
  const prefix = `exports/${export_id}`;
  const snap = await control(c.env).exportSnapshot(prefix);
  const manifest = {
    format: 1,
    export_id,
    exported_at: snap.exported_at,
    settings: {
      CLAIM_TTL_MINUTES: num(c.env.CLAIM_TTL_MINUTES, 5),
      SUBMIT_BACKSTOP_HOURS: num(c.env.SUBMIT_BACKSTOP_HOURS, 48),
      LIVENESS_MINUTES: num(c.env.LIVENESS_MINUTES, 10),
    },
    sequences: snap.sequences,
    tables: snap.tables,
    events_cursor: flushed
      ? { stream: "telemetry/events", object_key: flushed.key, line_offset: flushed.lines }
      : null,
  };
  // Written last: its presence means the export is complete.
  await c.env.STORE.put(`${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
  return c.json(manifest);
});

api.get("/admin/dispatchability", describeRoute({ summary: "Pending work no active daemon can claim", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => c.json(await control(c.env).dispatchability()));
api.get("/admin/stats", describeRoute({ summary: "Counts of everything, from job_counts and runs", tags: ["admin"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Stats) } } } } }), async (c) => c.json(await control(c.env).stats()));

// ====================================================================
// contract: the document is built from the router at request time, so it
// cannot list a route that does not exist. Schemas live in ./schemas.ts.
// ====================================================================

api.get(
  "/openapi.json",
  openAPIRouteHandler(api, {
    documentation: {
      info: {
        title: "nf_telemetry v2",
        version: "2.0.0",
        description:
          "Cloudflare-native control plane for curatedMetagenomicData processing. " +
          "Wire-compatible with v1: nf-client, the SLURM run wrapper and the Nextflow weblog " +
          "reporter only need a new base URL. Every route is served at both / and /api. " +
          "Writes require a bearer token except /telemetry and /runs/{run}/event. " +
          "See cf/README.md and cf/docs/diagrams.md in the repository.",
      },
      servers: [{ url: "https://nf-telemetry.seandavi.workers.dev/api" }],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      security: [{ bearer: [] }],
    },
  }),
);
api.get("/docs", Scalar({ url: "/openapi.json", pageTitle: "nf_telemetry v2 API" }));

api.get("/health", describeRoute({ summary: "Liveness probe", tags: ["health"], responses: { "200": { description: "OK" } } }), (c) => c.json({ message: "App Started", status: "Healthy", database: "Connected" }));

api.get("/health/db", describeRoute({
  summary: "Database reachability through Hyperdrive",
  tags: ["health"],
  responses: {
    "200": { description: "Connected; the database's Alembic revision", content: { "application/json": { schema: resolver(S.DatabaseHealth) } } },
    "503": { description: "Unreachable or not migrated" },
  },
}), async (c) => {
  const client = new Client({ connectionString: c.env.HYPERDRIVE.connectionString });
  try {
    await client.connect();
    const { rows } = await client.query("SELECT version_num FROM alembic_version");
    return c.json({ database: "ok", alembic_revision: String(rows[0]?.version_num ?? "") });
  } catch (err) {
    console.error("health/db", err);
    return c.json({ database: "error" }, 503); // no driver detail on a public route
  } finally {
    c.executionCtx.waitUntil(client.end().catch(() => {}));
  }
});

// ====================================================================
// app assembly
// ====================================================================

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) =>
  cors({ origin: (c.env.CORS_ORIGINS ?? "*").split(",").map((s) => s.trim()), credentials: true })(c, next),
);

/**
 * Routes that never require the bearer token. Reads stay open (the dashboard is
 * unauthenticated in v1). /telemetry must stay open because Nextflow's weblog
 * reporter cannot send headers, and /runs/{run}/event because the SLURM run
 * wrapper carries no token (v1 never required one there; run_name is an
 * unguessable UUIDv7 and events are best-effort, so the trust posture matches
 * the weblog). Exported so the rule is unit-tested rather than inferred.
 */
export function authExempt(method: string, path: string): boolean {
  return (
    method === "GET" ||
    method === "OPTIONS" ||
    path.endsWith("/telemetry") ||
    /\/runs\/[^/]+\/event$/.test(path) ||
    // The pipeline's per-task afterScript cannot carry a token either; it only
    // ever knows the run_name it was dispatched with, so the posture matches
    // /runs/{run}/event. Upload is bounded by TASK_LOG_MAX and the 400 guard.
    path.endsWith("/task-logs")
  );
}

app.use("*", async (c, next) => {
  const token = c.env.API_TOKEN;
  if (!token || authExempt(c.req.method, new URL(c.req.url).pathname)) {
    return next();
  }
  const auth = c.req.header("authorization") ?? "";
  if (!/^bearer /i.test(auth) || !constantTimeEqual(auth.slice(7).trim(), token)) {
    return c.json({ detail: "Bearer token required" }, 401);
  }
  return next();
});

app.route("/api", api);
app.route("/", api);

export default {
  fetch: app.fetch,

  /**
   * Daily snapshot of the whole control plane to R2. Every DO here is
   * rebuildable from it, which is the point — the spec's anti-entropy diff
   * assumed two independent state stores to reconcile; there is only one.
   */
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    if (sinkOnly(env)) {
      await sink(env).flush();
      return;
    }
    const snap = await control(env).snapshot();
    const day = new Date().toISOString().slice(0, 10);
    await env.STORE.put(`snapshots/${day}.json.gz`, await gzip(JSON.stringify(snap)));
    // Flush whatever is still buffered so a quiet day still lands its events.
    await sink(env).flush();
    // Then reclaim: retired versions' jobs move to R2, bounding the live table
    // at samples × active versions. Runs after the snapshot so the day's
    // backup still contains everything.
    await control(env).archiveRetiredJobs();
  },
} satisfies ExportedHandler<Env>;

// ====================================================================
// helpers
// ====================================================================

async function json(c: any): Promise<any> {
  return (await c.req.json().catch(() => ({}))) ?? {};
}

function num(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

const mins = (v: string | undefined, d: number) => num(v, d) * 60_000;
const hours = (v: string | undefined, d: number) => num(v, d) * 3_600_000;

function notFoundWorkflow(c: any) {
  return c.json({ detail: `Workflow ${c.req.param("pk")} not found` }, 404);
}

/**
 * The historical tier is DuckDB over the R2 event archive in the catalog
 * service (ADR-0009, #211). Proxy the GET there when CATALOG_URL is set. Unset,
 * unreachable, 404 (catalog without these routes) or 5xx all answer the same
 * 501 as before, so nothing changes until the catalog serves them.
 */
async function historicalTier(c: any) {
  const base: string | undefined = c.env.CATALOG_URL;
  if (base) {
    const { pathname, search } = new URL(c.req.url);
    const target = base.replace(/\/$/, "") + pathname.replace(/^\/api(?=\/)/, "") + search;
    try {
      const res = await fetch(target, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status !== 404 && res.status < 500) {
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
        });
      }
    } catch {
      /* unreachable or timed out: fall through to 501 */
    }
  }
  return c.json(
    {
      detail:
        "Historical metrics are served by the catalog service from the telemetry " +
        "event archive on R2, which is not reachable from here. See cf/README.md.",
    },
    501,
  );
}

/** Nextflow's own short form: two-char dir + six hex chars. */
function shortHash(taskHash: string): string {
  const [dir, rest] = taskHash.split("/", 2);
  return rest && rest.length > 6 ? `${dir}/${rest.slice(0, 6)}` : taskHash;
}

/**
 * v1's task_logs rows had integer ids that the dashboard uses only as React
 * keys. ponytail: derive one from the object key instead of keeping a counter
 * whose only job is to be unique.
 */
function keyId(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Nextflow sometimes ships the entire tz database inside a weblog event. */
function stripZoneIds(metadata: any): void {
  for (const k of ["start", "complete"]) {
    try {
      delete metadata.workflow[k].offset.availableZoneIds;
    } catch {
      /* absent — fine */
    }
  }
}
