/**
 * API Worker — the v1 wire protocol, unchanged.
 *
 * Every path, method, status code and payload shape below is what
 * `nextflow_telemetry` v1 served, because the things calling them (nf-client,
 * the SLURM run wrapper, Nextflow's `-with-weblog` reporter, the dashboard)
 * are the expensive things to change. Only what happens behind the endpoint is
 * different: the routes run SQL against PlanetScale Postgres through Hyperdrive
 * (ADR-0014; ControlStore in ./control-store.ts), and blobs live in R2.
 *
 * v1 mounted most routers under /api and kept /telemetry and /health at the
 * root, so the whole router is mounted at both prefixes here.
 */
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { ControlDO } from "./control-do";
import { ARCHIVE_CRON, ControlStore, ReadsetConflict, SWEEP_CRON, deadlinePolicy } from "./control-store";
import {
  AccessionError, BULK_MAX_BYTES, BulkParseError, BulkTooLarge, EnaError,
  classifySource, dropNonMetagenomic, estimate, fetchEnaRuns, groupSamples, libraryComposition, parseBulkNdjson,
} from "./registration-input";
import { connect, pgText } from "./db";
import { ProcessMetrics, QueryParamError, historyFilter, intParam, strParam } from "./process-metrics";
import { RunDO } from "./run-do";
import { SinkDO } from "./sink-do";
import { control, sink, type Env } from "./types";
import { describeRoute, openAPIRouteHandler, resolver } from "hono-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { z } from "zod";
import type { Client } from "pg";
import * as S from "./schemas";

export { ControlDO, RunDO, SinkDO };
export { api };

const NEXTFLOW_LOG_MAX = 16 * 1024 * 1024;
const WRAPPER_LOG_MAX = 4 * 1024 * 1024;
const TASK_LOG_MAX = 5 * 1024 * 1024;
const VALID_LOG_TYPES = new Set(["command_sh", "command_out", "command_err"]);

/**
 * What reset clears in R2, and nothing else. `telemetry/` is left out on purpose: `telemetry/events/`
 * is the frozen pre-cutover event archive, kept indefinitely (#592, ADR-0014 §5). Don't add it back.
 */
const R2_PREFIXES = [
  "ledger/",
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

type AppEnv = { Bindings: Env; Variables: { pg?: Promise<Client> } };

const api = new Hono<AppEnv>();

/** The request's pg client, connected on first use. */
function db(c: Context<AppEnv>): Promise<Client> {
  let p = c.get("pg");
  if (!p) {
    p = connect(c.env);
    c.set("pg", p);
  }
  return p;
}

async function store(c: Context<AppEnv>): Promise<ControlStore> {
  return new ControlStore(await db(c), deadlinePolicy(c.env));
}

// ====================================================================
// dispatch
// ====================================================================

api.post("/dispatch/batch", describeRoute({ summary: "Claim a batch of pending jobs and mint a run", tags: ["dispatch"], requestBody: { content: { "application/json": { schema: resolver(S.ClaimRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.ClaimedBatch) } } }, "204": { description: "Nothing pending for the requested workflows, or the cluster's circuit breaker is open (then X-Claim-Refused says why)" } } }), async (c) => {
  const body = await json(c);
  const limit = clamp(num(body.limit, 50), 1, 500);
  // Split comma-joined ids the way dispatchability does, so a daemon sending
  // ["a,b"] claims a and b instead of nothing (#250).
  const workflowIds = body.workflow_id == null ? null : ([] as string[]).concat(body.workflow_id)
    .flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);

  const { batch, refused } = await (await store(c)).claimBatch(limit, workflowIds?.length ? workflowIds : null, body.workflow_version || null, {
    // Blank or malformed is unknown, never a refused claim (#559).
    cluster: pgText(body.cluster)?.trim() || null,
    agent_id: pgText(body.agent_id)?.trim() || null,
  });
  if (refused !== null) c.header("X-Claim-Refused", refused);
  if (!batch) return c.body(null, 204);
  return c.json(batch);
});

api.post("/dispatch/submitted", describeRoute({ summary: "Confirm the run was handed to the executor", tags: ["dispatch"], requestBody: { content: { "application/json": { schema: resolver(S.SubmittedRequest) } } }, responses: { "200": { description: "OK" } } }), async (c) => {
  const body = await json(c);
  const runName = String(body.run_name ?? "");
  const ok = await (await store(c)).markSubmitted(runName, body.executor_job_id ?? null);
  if (!ok) return c.json({ detail: `No claimed run with name '${runName}' found` }, 404);
  return c.json({ run_name: runName, status: "submitted" });
});

api.post("/dispatch/requeue-expired", describeRoute({ summary: "Deprecated no-op: claim expiry is a deadline column now", tags: ["dispatch"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  c.header("Link", '</docs/v2.md#claim-ttl>; rel="deprecation"');
  return c.json({ requeued_runs: 0 });
});

// ====================================================================
// telemetry (Nextflow weblog) — intentionally unauthenticated: the weblog
// reporter has no way to send a bearer token.
// ====================================================================

api.post("/telemetry", describeRoute({ summary: "Nextflow weblog event (unauthenticated: the reporter cannot send headers)", tags: ["telemetry"], responses: { "200": { description: "OK" } } }), async (c) => {
  const body = await json(c);
  stripZoneIds(body?.metadata);

  await (await store(c)).applyWeblogEvent(body);
  return c.json(body);
});

// ====================================================================
// run lifecycle events (wrapper / pipeline hooks / daemon)
// ====================================================================

api.post("/runs/:run_name/event", describeRoute({ summary: "Run-lifecycle event from the SLURM wrapper (multipart; unauthenticated)", tags: ["runs"], requestBody: { required: true, content: { "multipart/form-data": { schema: resolver(S.RunEventForm) } } }, responses: { "201": { description: "OK", content: { "application/json": { schema: resolver(S.RunEventAccepted) } } }, "404": { description: "Log attachments for an unknown run" }, "413": { description: "A log attachment is too large" }, "422": { description: "Malformed form or event" } } }), async (c) => {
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
  if (ev.type === "slurm_state" && !S.SlurmStateEvent.safeParse(ev).success) {
    return c.json({ detail: "a slurm_state event needs state (non-blank string); reason is a string or null" }, 422);
  }

  const nextflowLog: unknown = form.get("nextflow_log");
  const wrapperLog: unknown = form.get("wrapper_output_log");
  const attachments = [nextflowLog, wrapperLog].filter((f): f is File => f instanceof File);

  if (attachments.length && ev.type !== "wrapper_exited") {
    return c.json(
      { detail: `log attachments are only valid on wrapper_exited events; received type=${ev.type}.` },
      422,
    );
  }
  if (attachments.length && !(await (await store(c)).runExists(runName))) {
    return c.json({ detail: `No run '${runName}'; refusing to store attachments as orphan.` }, 404);
  }
  if (nextflowLog instanceof File && nextflowLog.size > NEXTFLOW_LOG_MAX) {
    return c.json({ detail: `nextflow_log exceeds ${NEXTFLOW_LOG_MAX} byte limit.` }, 413);
  }
  if (wrapperLog instanceof File && wrapperLog.size > WRAPPER_LOG_MAX) {
    return c.json({ detail: `wrapper_output_log exceeds ${WRAPPER_LOG_MAX} byte limit.` }, 413);
  }

  let logUploaded = false;
  let wrapperUploaded = false;
  if (nextflowLog instanceof File) {
    await c.env.STORE.put(`nextflow-logs/${runName}/nextflow.log`, await nextflowLog.arrayBuffer());
    logUploaded = true;
  }
  if (wrapperLog instanceof File) {
    await c.env.STORE.put(`nextflow-logs/${runName}/wrapper_output.log`, await wrapperLog.arrayBuffer());
    wrapperUploaded = true;
  }

  await (await store(c)).applyRunEvent(runName, ev, { nextflowLogUploaded: logUploaded });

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
  const offset = clamp(num(c.req.query("offset"), 0), 0, Number.MAX_SAFE_INTEGER);
  const res = await (await store(c)).listRuns({
    status: c.req.query("status") ?? null,
    workflow_id: c.req.query("workflow_id") ?? null,
    limit,
    offset,
  });
  return c.json({ ...res, limit, offset });
});

api.get("/runs/:run_name", describeRoute({ summary: "One run with job counts, classification and log availability", tags: ["runs"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RunDetail) } } }, "404": { description: "Unknown run" } } }), async (c) => {
  const runName = c.req.param("run_name");
  const row = (await (await store(c)).getRun(runName)) as Record<string, unknown> | null;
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
  try {
    return c.json(await (await store(c)).registerSample(body), 201);
  } catch (err) {
    if (err instanceof ReadsetConflict) {
      return c.json({ detail: `runs already belong to another readset: ${err.runs.join(", ")}` }, 409);
    }
    throw err;
  }
});

api.post("/samples/bulk", describeRoute({ summary: "Register many samples from an NDJSON body in one transaction (?collection= is the default collection)", tags: ["samples"], requestBody: { content: { "application/x-ndjson": { schema: { type: "string" } } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.BulkRegistered) } } }, "409": { description: "A run already belongs to another readset" }, "413": { description: "Body over 16 MiB or 100,000 rows" }, "415": { description: "Not application/x-ndjson" }, "422": { description: "A bad line" } } }), async (c) => {
  const mediaType = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/x-ndjson") return c.json({ detail: "Content-Type must be application/x-ndjson" }, 415);
  const tooLarge = () => c.json({ detail: "body exceeds the 16 MiB limit" }, 413);
  if (num(c.req.header("content-length"), 0) > BULK_MAX_BYTES) return tooLarge();
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength > BULK_MAX_BYTES) return tooLarge();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    return c.json({ detail: "body is not UTF-8" }, 422);
  }
  let rows;
  try {
    rows = parseBulkNdjson(text, c.req.query("collection") || null);
  } catch (err) {
    if (err instanceof BulkTooLarge) return c.json({ detail: err.message }, 413);
    if (err instanceof BulkParseError) return c.json({ detail: err.message }, 422);
    throw err;
  }
  if (!rows.length) {
    return c.json({ received: 0, samples_inserted: 0, samples_updated: 0, collections_created: 0, memberships_added: 0, readset_runs_added: 0 });
  }
  try {
    return c.json(await (await store(c)).registerSamples(rows));
  } catch (err) {
    if (err instanceof ReadsetConflict) {
      return c.json({ detail: `runs already belong to another readset: ${err.runs.join(", ")}` }, 409);
    }
    throw err;
  }
});

api.get("/samples", describeRoute({ summary: "List samples with search and collection filters", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.SampleList) } } } } }), async (c) => {
  const limit = clamp(num(c.req.query("limit"), 100), 1, 1000);
  const offset = clamp(num(c.req.query("offset"), 0), 0, Number.MAX_SAFE_INTEGER);
  const res = await (await store(c)).listSamples({
    limit,
    offset,
    search: c.req.query("search") ?? null,
    collection: c.req.query("collection") ?? null,
  });
  return c.json({ ...res, limit, offset });
});

api.get("/samples/facets/collections", describeRoute({ summary: "Per-collection sample counts over the whole catalog", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CollectionFacets) } } } } }), async (c) => c.json(await (await store(c)).collectionFacets()));

api.get("/samples/by-srr/:srr", describeRoute({ summary: "Look up the sample containing an SRR accession", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Sample) } } }, "404": { description: "No sample has that SRR" } } }), async (c) => {
  const row = await (await store(c)).getSampleByRun(c.req.param("srr"));
  return row ? c.json(row) : c.json({ detail: `No sample found with SRR '${c.req.param("srr")}'` }, 404);
});

api.get("/samples/by-biosample/:biosample_id", describeRoute({ summary: "Samples annotated with a BioSample id", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Sample)) } } } } }), async (c) =>
  c.json(await (await store(c)).getSamplesByBiosample(c.req.param("biosample_id"))),
);

api.get("/samples/:sample_id", describeRoute({ summary: "One sample by content address", tags: ["samples"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Sample) } } }, "404": { description: "Unknown sample" } } }), async (c) => {
  const row = await (await store(c)).getSample(c.req.param("sample_id"));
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
  const { workflow, conflict } = await (await store(c)).registerWorkflow(body);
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

api.get("/workflows", describeRoute({ summary: "List workflow versions", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Workflow)) } } } } }), async (c) => c.json(await (await store(c)).listWorkflows(c.req.query("status") ?? null)));

api.get("/workflows/:pk{[0-9]+}", describeRoute({ summary: "One workflow version by pk", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } }, "404": { description: "Unknown workflow" } } }), async (c) => {
  const pk = int4Param(c.req.param("pk"));
  if (pk === null) return notFoundWorkflow(c);
  const row = await (await store(c)).getWorkflow(pk);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.patch("/workflows/:pk{[0-9]+}/status", describeRoute({ summary: "Pause, resume or retire a version; in-flight runs finish", tags: ["workflows"], requestBody: { content: { "application/json": { schema: resolver(S.WorkflowStatusRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } } } }), async (c) => {
  const { status } = await json(c);
  if (!["active", "paused", "retired"].includes(status)) {
    return c.json({ detail: "status must be one of: active, paused, retired" }, 422);
  }
  const pk = int4Param(c.req.param("pk"));
  if (pk === null) return notFoundWorkflow(c);
  const row = await (await store(c)).updateWorkflowStatus(pk, status);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.patch("/workflows/:pk{[0-9]+}/revision", describeRoute({ summary: "Move the git revision without forcing reprocessing (ADR-0004)", tags: ["workflows"], requestBody: { content: { "application/json": { schema: resolver(S.WorkflowRevisionRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Workflow) } } } } }), async (c) => {
  const { revision } = await json(c);
  if (!revision) return c.json({ detail: "revision is required" }, 422);
  const pk = int4Param(c.req.param("pk"));
  if (pk === null) return notFoundWorkflow(c);
  const row = await (await store(c)).updateWorkflowRevision(pk, revision);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.get("/workflows/:pk{[0-9]+}/job-summary", describeRoute({ summary: "Job counts by status", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.JobSummary) } } } } }), async (c) => {
  const pk = int4Param(c.req.param("pk"));
  if (pk === null) return notFoundWorkflow(c);
  const row = await (await store(c)).jobSummary(pk);
  return row ? c.json(row) : notFoundWorkflow(c);
});

api.get("/workflows/:pk{[0-9]+}/jobs", describeRoute({ summary: "A registration's jobs in id order, keyset-paged (?status=&after=<job_id>&limit=)", tags: ["workflows"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.JobList) } } }, "404": { description: "Unknown workflow" } } }), async (c) => {
  const pk = int4Param(c.req.param("pk"));
  if (pk === null) return notFoundWorkflow(c);
  const ctl = await store(c);
  if (!(await ctl.getWorkflow(pk))) return notFoundWorkflow(c);
  const limit = clamp(num(c.req.query("limit"), 1000), 1, 5000);
  const after = clamp(num(c.req.query("after"), 0), 0, S.INT4_MAX);
  const items = await ctl.listJobs(pk, { status: c.req.query("status") ?? null, after, limit });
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

api.put("/daemons/heartbeat", describeRoute({ summary: "Daemon heartbeat; upserts the fleet row", tags: ["daemons"], requestBody: { content: { "application/json": { schema: resolver(S.DaemonHeartbeatRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Daemon) } } } } }), async (c) => {
  const parsed = S.DaemonHeartbeatRequest.safeParse(await json(c));
  if (!parsed.success) {
    return c.json({ detail: "agent_id and hostname are required; status is idle, running or stopped" }, 422);
  }
  return c.json(await (await store(c)).daemonHeartbeat(parsed.data));
});

api.get("/daemons", describeRoute({ summary: "List daemons (active = seen within 2 min)", tags: ["daemons"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Daemon)) } } } } }), async (c) =>
  c.json(await (await store(c)).listDaemons(c.req.query("active_only") === "true")),
);
api.get("/daemons/", describeRoute({ summary: "Alias of /daemons", tags: ["daemons"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Daemon)) } } } } }), async (c) =>
  c.json(await (await store(c)).listDaemons(c.req.query("active_only") === "true")),
);

api.delete("/daemons/:agent_id{.+}", describeRoute({ summary: "Remove a daemon row", tags: ["daemons"], responses: { "200": { description: "OK" } } }), async (c) => {
  const id = c.req.param("agent_id");
  const ok = await (await store(c)).deleteDaemon(id);
  return ok ? c.json({ deleted: id }) : c.json({ detail: `Agent '${id}' not found` }, 404);
});

// ====================================================================
// cohorts (collections)
// ====================================================================

api.get("/cohorts", describeRoute({ summary: "List collections with sample counts", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Cohort)) } } } } }), async (c) => c.json(await (await store(c)).listCohorts()));
api.get("/cohorts/leaderboard", describeRoute({ summary: "Completion progress per collection against active workflows", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Cohort)) } } } } }), async (c) => c.json(await (await store(c)).leaderboard()));

api.get("/cohorts/:id/summary", describeRoute({ summary: "Job status breakdown for one collection", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CohortSummary) } } }, "404": { description: "Unknown cohort" } } }), async (c) => {
  const row = await (await store(c)).cohortSummary(c.req.param("id"), {
    workflow_id: c.req.query("workflow_id") ?? null,
    workflow_version: c.req.query("workflow_version") ?? null,
    all_workflows: boolParam(c.req.query("all_workflows")),
  });
  return row ? c.json(row) : c.json({ detail: `Cohort '${c.req.param("id")}' not found.` }, 404);
});

api.get("/cohorts/:id/failures", describeRoute({ summary: "Failed tasks for a (cohort, process), newest first, from task_events", tags: ["cohorts"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CohortFailures) } } }, "404": { description: "Unknown cohort" }, "422": { description: "process is required, or a parameter is out of range" } } }), (c) =>
  historical(
    c,
    (q) => ({
      process: strParam(q, "process") ?? bad("process is required"),
      workflowId: strParam(q, "workflow_id"),
      workflowVersion: strParam(q, "workflow_version"),
      allWorkflows: boolParam(q.all_workflows),
      limit: intParam(q, "limit", 200, 1, 1000),
      offset: intParam(q, "offset", 0, 0),
    }),
    async (m, opts) => {
      const id = c.req.param("id");
      const page = await m.cohortFailures(id, opts);
      return page ? { collection_id: id, process: opts.process, ...page } : c.json({ detail: `Cohort '${id}' not found.` }, 404);
    },
  ),
);

// ====================================================================
// metrics
// ====================================================================

api.get("/metrics/processes/running", describeRoute({ summary: "In-flight process counts from task_events", tags: ["metrics"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RunningProcesses) } } } } }), async (c) => {
  return c.json({ generated_at_utc: new Date().toISOString(), ...(await (await store(c)).runningProcesses()) });
});

const rankedFilter = (limitDefault: number, limitMax: number) => (q: Record<string, string>) => ({
  minSamples: intParam(q, "min_samples", 5, 1),
  limit: intParam(q, "limit", limitDefault, 1, limitMax),
  f: historyFilter(q),
});

/** A historical route's responses: the schema on 200, plus the two query-parameter errors. */
const historicalResponses = (schema: z.ZodType) => ({
  "200": { description: "OK", content: { "application/json": { schema: resolver(schema) } } },
  "400": { description: "window_days and window_hours were both given" },
  "422": { description: "A parameter is malformed or out of range" },
});

api.get("/metrics/processes/summary", describeRoute({ summary: "Process execution summary: KPI cards and ranked failing and retried processes", tags: ["metrics"], responses: historicalResponses(S.ProcessSummary) }), (c) =>
  historical(c, rankedFilter(10, 200), (m, p) => m.summary(p.f, p.minSamples, p.limit)));

api.get("/metrics/processes/retries", describeRoute({ summary: "Retry statistics by process and attempt", tags: ["metrics"], responses: historicalResponses(S.ProcessRetries) }), (c) =>
  historical(c, rankedFilter(50, 500), (m, p) => m.retries(p.f, p.minSamples, p.limit)));

api.get("/metrics/processes/resources-by-attempt", describeRoute({ summary: "CPU, memory and I/O usage by process and attempt", tags: ["metrics"], responses: historicalResponses(S.ProcessResourcesByAttempt) }), (c) =>
  historical(c, rankedFilter(100, 1000), (m, p) => m.resourcesByAttempt(p.f, p.minSamples, p.limit)));

api.get("/metrics/processes/failures", describeRoute({ summary: "Failure rate by process", tags: ["metrics"], responses: historicalResponses(S.ProcessFailures) }), (c) =>
  historical(c, rankedFilter(50, 500), (m, p) => m.failures(p.f, p.minSamples, p.limit)));

api.get("/metrics/processes/failure-signatures", describeRoute({ summary: "Failure counts by process, exit code and error action", tags: ["metrics"], responses: historicalResponses(S.ProcessFailureSignatures) }), (c) =>
  historical(c, (q) => ({ limit: intParam(q, "limit", 100, 1, 1000), f: historyFilter(q) }), (m, p) => m.failureSignatures(p.f, p.limit)));

api.get("/metrics/processes/tasks", describeRoute({ summary: "Individual process_completed task browser, newest first", tags: ["metrics"], responses: historicalResponses(S.ProcessTasks) }), (c) =>
  historical(
    c,
    (q) => ({
      process: strParam(q, "process"),
      status: strParam(q, "status"),
      limit: intParam(q, "limit", 50, 1, 500),
      offset: intParam(q, "offset", 0, 0),
      f: historyFilter(q),
    }),
    (m, p) => m.tasks(p.f, p),
  ));

api.get("/metrics/processes/timeline", describeRoute({ summary: "Success and failure counts per hour, day or week", tags: ["metrics"], responses: historicalResponses(S.ProcessTimeline) }), (c) =>
  historical(
    c,
    (q) => {
      const bucket = strParam(q, "bucket") ?? "hour";
      if (bucket !== "hour" && bucket !== "day" && bucket !== "week") bad("bucket must be 'hour', 'day', or 'week'");
      return { bucket: bucket as "hour" | "day" | "week", process: strParam(q, "process"), f: historyFilter(q) };
    },
    (m, p) => m.timeline(p.f, p.bucket, p.process),
  ));

/** Parse with `parse` (a QueryParamError becomes a {detail} 400 or 422), then run `fn` on this request's pg client. */
async function historical<P>(
  c: Context<AppEnv>,
  parse: (q: Record<string, string>) => P,
  fn: (m: ProcessMetrics, p: P) => Promise<unknown>,
): Promise<Response> {
  let parsed: P;
  try {
    parsed = parse(c.req.query());
  } catch (err) {
    if (err instanceof QueryParamError) return c.json({ detail: err.message }, err.status);
    throw err;
  }
  const out = await fn(new ProcessMetrics(await db(c)), parsed);
  return out instanceof Response ? out : c.json(out);
}

function bad(message: string): never {
  throw new QueryParamError(422, message);
}

// ====================================================================
// jobs
// ====================================================================

api.get("/jobs/completion-timeline", describeRoute({ summary: "Jobs completed and jobs left per UTC day, active workflow versions only (?window_days=30, 1–365)", tags: ["jobs"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.CompletionTimeline) } } }, "422": { description: "bucket is not 'day'" } } }), async (c) => {
  if ((c.req.query("bucket") || "day") !== "day") return c.json({ detail: "bucket must be 'day'" }, 422);
  const windowDays = clamp(num(c.req.query("window_days") || undefined, 30), 1, 365);
  return c.json(await (await store(c)).completionTimeline(windowDays));
});

// ====================================================================
// submissions
// ====================================================================

api.post("/submissions", describeRoute({ summary: "Register a study's samples from ENA by accession (dry_run previews)", tags: ["submissions"], requestBody: { content: { "application/json": { schema: resolver(S.SubmissionRequest) } } }, responses: { "201": { description: "OK", content: { "application/json": { schema: resolver(S.SubmissionReceipt) } } }, "400": { description: "Not a study accession, or no runs found" }, "409": { description: "A run already belongs to another readset" }, "422": { description: "Bad request body" }, "502": { description: "ENA lookup failed" } } }), async (c) => {
  const parsed = S.SubmissionRequest.safeParse(await json(c));
  if (!parsed.success) return c.json({ detail: "accession is required; method is ena_accession; dry_run is a boolean" }, 422);
  const accession = parsed.data.accession.trim();
  const dry = parsed.data.dry_run;
  const submission_id = dry ? "" : crypto.randomUUID().replaceAll("-", "");
  const collection_id = accession.toUpperCase();
  // The operator bearer is the only identity the Worker has (Python's name for it).
  const submitted_by = "operator-token";
  try {
    // The database connection opens only after ENA has answered (store(c) connects lazily).
    const source = classifySource(accession);
    const rows = await fetchEnaRuns(accession);
    const { kept, warnings: dropped } = dropNonMetagenomic(rows);
    const samples = await groupSamples(kept, collection_id);
    if (!samples.length) throw new AccessionError(`no runs found for '${accession}'`);
    const { composition, warnings: amplicon } = libraryComposition(rows); // every run, so the approver sees what was dropped
    const warnings = [...amplicon, ...dropped];
    let status: "dry_run" | "succeeded";
    let counts;
    if (dry) {
      const { conflicts, ...pv } = await (await store(c)).previewSubmission(samples);
      if (conflicts.length) warnings.push(`${conflicts.length} run(s) already belong to another readset (${conflicts.join(", ")}); registering would fail`);
      status = "dry_run";
      counts = pv;
    } else {
      counts = await (await store(c)).createSubmission({ submission_id, accession, collection_id, source, submitted_by }, samples);
      status = "succeeded";
    }
    return c.json({ submission_id, collection_id, source, type: "project", status, library_composition: composition, warnings, estimate: estimate(samples), ...counts }, 201);
  } catch (err) {
    let answer: { detail: string; status: 400 | 409 | 502 };
    if (err instanceof AccessionError) answer = { detail: err.message, status: 400 };
    else if (err instanceof EnaError) answer = { detail: `ENA lookup failed: ${err.message}`, status: 502 };
    else if (err instanceof ReadsetConflict) answer = { detail: `runs already belong to another readset: ${err.runs.join(", ")}`, status: 409 };
    else throw err;
    if (!dry) await (await store(c)).recordFailedSubmission({ submission_id, accession, collection_id, submitted_by, error: answer.detail });
    return c.json({ detail: answer.detail }, answer.status);
  }
});

api.get("/submissions/:submission_id", describeRoute({ summary: "One submission record", tags: ["submissions"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Submission) } } }, "404": { description: "Unknown submission" } } }), async (c) => {
  const row = await (await store(c)).getSubmission(c.req.param("submission_id"));
  return row ? c.json(row) : c.json({ detail: `Submission '${c.req.param("submission_id")}' not found` }, 404);
});

// ====================================================================
// admin
// ====================================================================

api.post("/admin/reconcile-jobs", describeRoute({ summary: "Create pending jobs for samples × active workflow versions", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => c.json({ jobs_created: await (await store(c)).reconcileJobs() }));

api.post("/admin/reset-running", describeRoute({ summary: "Reset running/failed jobs of a workflow to pending (?workflow_pk=)", tags: ["admin"], responses: { "200": { description: "OK" }, "422": { description: "workflow_pk is missing or not an integer" } } }), async (c) => {
  const pk = int4Param(c.req.query("workflow_pk") ?? "");
  if (pk === null) return c.json({ detail: "workflow_pk is required and must be an integer" }, 422);
  return c.json({ reset: await (await store(c)).resetJobsToPending(pk) });
});

api.post("/admin/close-run", describeRoute({ summary: "Force-close a run as completed and sweep its jobs", tags: ["admin"], requestBody: { content: { "application/json": { schema: resolver(S.CloseRunRequest) } } }, responses: { "200": { description: "OK" } } }), async (c) => {
  const runName = c.req.query("run_name") ?? (await json(c)).run_name;
  if (!runName) return c.json({ detail: "run_name is required" }, 422);
  const res = await (await store(c)).closeRun(runName, "completed", null);
  if (!res) return c.json({ detail: `No workflow run with name '${runName}'` }, 404);
  return c.json({ run_name: runName, already_closed: res.already_closed, swept: res.swept });
});

// Both of these were cron-driven sweeps in v1. The `* * * * *` Cron Trigger does it now
// (`scheduled`, below), so they have nothing to do. They're kept so existing crontabs and
// scripts don't 404.
api.post("/admin/expire-stale-runs", describeRoute({ summary: "Deprecated no-op: the submit backstop is a deadline column now", tags: ["admin"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  return c.json({ stale_runs_closed: 0, jobs_swept: 0 });
});

api.post("/admin/heartbeat-watchdog", describeRoute({ summary: "Deprecated no-op: liveness is a deadline column now", tags: ["admin"], deprecated: true, responses: { "200": { description: "OK" } } }), (c) => {
  c.header("Deprecation", "true");
  return c.json({
    checked_at: new Date().toISOString(),
    stale_after_minutes: 0,
    stale_runs_failed: 0,
    jobs_swept: 0,
    runs: [],
  });
});

api.get("/admin/dead-letter", describeRoute({ summary: "List dead-lettered jobs (filters: workflow_pk, collection, resolved)", tags: ["admin"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.DeadLetterList) } } }, "422": { description: "Bad filter" } } }), async (c) => {
  const pk = c.req.query("workflow_pk");
  if (pk !== undefined && int4Param(pk) === null) return c.json({ detail: "workflow_pk must be an integer" }, 422);
  const resolvedQ = c.req.query("resolved");
  const resolvedValues: Record<string, boolean> = { true: true, "1": true, false: false, "0": false };
  if (resolvedQ !== undefined && !(resolvedQ in resolvedValues)) return c.json({ detail: "resolved must be true or false" }, 422);
  const limit = clamp(num(c.req.query("limit"), 100), 1, 1000);
  const offset = clamp(num(c.req.query("offset"), 0), 0, Number.MAX_SAFE_INTEGER);
  const res = await (await store(c)).listDeadLetter({
    workflow_pk: pk === undefined ? null : Number(pk),
    collection: c.req.query("collection") ?? null,
    resolved: resolvedQ === undefined ? null : resolvedValues[resolvedQ],
    limit,
    offset,
  });
  return c.json({ ...res, limit, offset });
});

api.post("/admin/requeue-dead-letter", describeRoute({ summary: "Return dead-lettered jobs to pending (optional filters: workflow_pk, collection, job_ids)", tags: ["admin"], requestBody: { content: { "application/json": { schema: resolver(S.RequeueDeadLetterRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.RequeuedDeadLetter) } } }, "422": { description: "Malformed filters" } } }), async (c) => {
  const badFilters = () => c.json({ detail: "filters are workflow_pk (integer), collection (string) and job_ids (list of integers)" }, 422);
  let body: unknown;
  try {
    body = await jsonOrEmpty(c);
  } catch {
    return badFilters();
  }
  const parsed = S.RequeueDeadLetterRequest.safeParse(body);
  if (!parsed.success) return badFilters();
  return c.json({ requeued: await (await store(c)).requeueDeadLetter(parsed.data) });
});

api.post("/admin/rerun-completed", describeRoute({
  summary: "Return completed jobs to pending, to run them again on the current revision",
  tags: ["admin"],
  requestBody: { content: { "application/json": { schema: resolver(S.RerunCompletedRequest) } } },
  responses: {
    "200": { description: "The job ids returned to pending; jobs that weren't completed are left alone", content: { "application/json": { schema: resolver(S.RerunCompleted) } } },
    "422": { description: "job_ids is missing, empty or malformed" },
  },
}), async (c) => {
  const parsed = S.RerunCompletedRequest.safeParse(await json(c));
  if (!parsed.success) return c.json({ detail: "job_ids (non-empty list of integers) is required" }, 422);
  return c.json({ requeued: await (await store(c)).rerunCompleted(parsed.data.job_ids) });
});

api.post("/admin/archive-retired", describeRoute({ summary: "Archive retired versions' jobs to R2 now instead of at the daily 06:00 UTC cron (?workflow_pk=)", tags: ["admin"], responses: { "200": { description: "OK" }, "422": { description: "workflow_pk is not an integer" } } }), async (c) => {
  const pk = c.req.query("workflow_pk");
  if (pk !== undefined && (int4Param(pk) ?? -1) < 0) return c.json({ detail: "workflow_pk must be an integer" }, 422);
  return c.json(await (await store(c)).archiveRetiredJobs(c.env.STORE, pk === undefined ? null : Number(pk)));
});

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
  const updated = await (await store(c)).setJobPriority(collection_id, priority, pk);
  if (updated === null) {
    const what = pk === null ? `Collection '${collection_id}'` : `Collection '${collection_id}' or workflow ${pk}`;
    return c.json({ detail: `${what} not found` }, 404);
  }
  return c.json({ updated });
});

/**
 * Wipe every trace of state: the control tables and the R2 prefixes. The
 * teardown half of the dev loop — reset, re-migrate, test again.
 *
 * Guarded by an env flag as well as the bearer token, because the token is
 * shared with every other write route and a fat-fingered path should not be
 * able to empty the control plane. `resetAllowed` fails closed: anything other
 * than the exact string "true" refuses.
 */
api.post("/admin/reset", describeRoute({ summary: "Truncate the control tables and clear the R2 prefixes. Requires ALLOW_RESET=true", tags: ["admin"], responses: { "200": { description: "OK" }, "403": { description: "ALLOW_RESET is not true" } } }), async (c) => {
  if (!resetAllowed(c.env)) {
    return c.json({ detail: "Reset is disabled here. Set ALLOW_RESET=true to enable it." }, 403);
  }
  const cleared = await (await store(c)).reset();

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

  return c.json({ cleared, r2_objects_deleted: objects });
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

// Circuit breaker per cluster (#560). A cluster is known once a claim has named it.
const unknownCluster = (c: Context<AppEnv>) => c.json({ detail: `No claim has named cluster '${c.req.param("cluster")}'` }, 404);

api.get("/admin/breakers", describeRoute({ summary: "Circuit breaker of every cluster that has claimed by name", tags: ["admin"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(z.array(S.Breaker)) } } } } }), async (c) => c.json(await (await store(c)).listBreakers()));

api.post("/admin/breakers/:cluster/open", describeRoute({ summary: "Stop a cluster's claims until an admin closes the breaker; its runs in flight go on", tags: ["admin"], requestBody: { content: { "application/json": { schema: resolver(S.OpenBreakerRequest) } } }, responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Breaker) } } }, "404": { description: "No claim has named this cluster" }, "422": { description: "Malformed body" } } }), async (c) => {
  const parsed = S.OpenBreakerRequest.safeParse(await jsonOrEmpty(c).catch(() => null));
  if (!parsed.success) return c.json({ detail: "body must be empty or {\"reason\": string}" }, 422);
  const row = await (await store(c)).holdBreaker(c.req.param("cluster"), pgText(parsed.data.reason)?.trim() || null);
  return row ? c.json(row) : unknownCluster(c);
});

api.post("/admin/breakers/:cluster/close", describeRoute({ summary: "Let a cluster claim again now", tags: ["admin"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Breaker) } } }, "404": { description: "No claim has named this cluster" } } }), async (c) => {
  const row = await (await store(c)).closeBreaker(c.req.param("cluster"));
  return row ? c.json(row) : unknownCluster(c);
});

api.get("/admin/dispatchability", describeRoute({ summary: "Pending work no active daemon can claim", tags: ["admin"], responses: { "200": { description: "OK" } } }), async (c) => c.json(await (await store(c)).dispatchability()));
api.get("/admin/stats", describeRoute({ summary: "Counts of everything", tags: ["admin"], responses: { "200": { description: "OK", content: { "application/json": { schema: resolver(S.Stats) } } } } }), async (c) => c.json(await (await store(c)).stats()));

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
          "Control plane for curatedMetagenomicData processing: a Cloudflare Worker on Postgres. " +
          "Wire-compatible with v1: nf-client, the SLURM run wrapper and the Nextflow weblog " +
          "reporter only need a new base URL. Every route is served at both / and /api. " +
          "Writes require a bearer token except /telemetry, /runs/{run}/event and /task-logs; " +
          "they answer 503 while the server has no API_TOKEN configured. " +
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
  try {
    const { rows } = await (await db(c)).query("SELECT version_num FROM alembic_version");
    // `alembic downgrade base` leaves the table there, and empty.
    if (!rows.length) throw new Error("alembic_version is empty: the database is not migrated");
    return c.json({ database: "ok", alembic_revision: String(rows[0].version_num) });
  } catch (err) {
    console.error("health/db", err);
    return c.json({ database: "error" }, 503); // no driver detail on a public route
  }
});

// ====================================================================
// app assembly
// ====================================================================

const app = new Hono<AppEnv>();

// Closes the request's pg client, if a route opened one, after the response is built.
app.use("*", async (c, next) => {
  try {
    await next();
  } finally {
    const p = c.get("pg");
    if (p) c.executionCtx.waitUntil(p.then((cl) => cl.end()).catch(() => {}));
  }
});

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
  if (authExempt(c.req.method, new URL(c.req.url).pathname)) return next();
  const token = c.env.API_TOKEN;
  // Fail closed: with no token configured no bearer could succeed, so this is a server misconfiguration.
  if (!token) return c.json({ detail: "API_TOKEN is not configured; writes are refused" }, 503);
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
  async scheduled(controller, env, _ctx) {
    const client = await connect(env);
    try {
      const store = new ControlStore(client, deadlinePolicy(env));
      if (controller.cron === SWEEP_CRON) {
        const r = await store.sweepDeadlines();
        if (r.shifted) console.warn(JSON.stringify({ event: "deadline.sweep.grace", gap_seconds: r.gap_seconds, shifted: r.shifted }));
        if (r.skipped || r.expired_claims || r.backstop_failures || r.liveness_failures || r.errors) {
          console.log(JSON.stringify({ event: "deadline.sweep", ...r }));
        }
      } else if (controller.cron === ARCHIVE_CRON) {
        console.log(JSON.stringify({ event: "retired_archive.done", ...(await store.archiveRetiredJobs(env.STORE, null)) }));
      } else {
        console.error(`scheduled: unknown cron '${controller.cron}'`);
      }
    } finally {
      await client.end().catch(() => {});
    }
  },
} satisfies ExportedHandler<Env>;

// ====================================================================
// helpers
// ====================================================================

async function json(c: any): Promise<any> {
  return (await c.req.json().catch(() => ({}))) ?? {};
}

/** The JSON body; `{}` when the body is empty or JSON `null`. Throws SyntaxError on malformed JSON (unlike `json`, which swallows it). */
async function jsonOrEmpty(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  return JSON.parse(text) ?? {};
}

function num(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

/** An integer path or query value inside int4; else null (Postgres would fail the query on it). */
function int4Param(v: string): number | null {
  return /^-?\d+$/.test(v) && S.Int4.safeParse(Number(v)).success ? Number(v) : null;
}

/** The true spellings FastAPI accepted on these routes; anything else, or absent, is false. */
function boolParam(v: string | undefined): boolean {
  return /^(1|t|true|y|yes|on)$/i.test(v ?? "");
}

function notFoundWorkflow(c: any) {
  return c.json({ detail: `Workflow ${c.req.param("pk")} not found` }, 404);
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
