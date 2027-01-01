/** Shared helpers for the Worker's tests: HTTP calls as the clients make them, and direct SQL on the test database. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { Client } from "pg";
import worker from "../src/index";

export const TOKEN = "test-token";

/**
 * One request through the Worker's handler, in the test's own isolate. Not SELF.fetch: in this
 * version of the test pool each of its calls makes all later ones slower (1 ms at first, over
 * 100 ms after 600), and the whole suite shares one runtime.
 */
async function fetchWorker(url: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** An authenticated JSON call, as nf-client makes it. */
export async function call(method: string, path: string, body?: unknown): Promise<Response> {
  return fetchWorker(`https://x${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
export const post = (path: string, body: unknown) => call("POST", path, body);
export const put = (path: string, body: unknown) => call("PUT", path, body);
export const patch = (path: string, body: unknown) => call("PATCH", path, body);
export const get = (path: string) => call("GET", path);

/** An authenticated POST with a raw body and content type (NDJSON bulk bodies). */
export async function postBody(path: string, body: string | ArrayBuffer, contentType: string): Promise<Response> {
  return fetchWorker(`https://x${path}`, {
    method: "POST",
    headers: { "content-type": contentType, authorization: `Bearer ${TOKEN}` },
    body,
  });
}

/**
 * A call through `worker.fetch` in the test's own isolate, so `vi.spyOn(globalThis, "fetch")`
 * mocks outbound calls (ENA) made inside the handler. `pg` uses cloudflare:sockets, not fetch.
 */
export async function workerCall(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetchWorker(`https://x${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A Nextflow weblog event, unauthenticated as the reporter is. */
export async function weblog(runName: string, event: string, extra: Record<string, unknown> = {}): Promise<Response> {
  return fetchWorker("https://x/telemetry", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId: "nf-uuid-1", runName, event, utcTime: new Date().toISOString(), ...extra }),
  });
}

/** A run-lifecycle event exactly the way run_wrapper posts it: multipart, unauthenticated. */
export async function runEvent(runName: string, ev: Record<string, unknown>, files: Record<string, File> = {}): Promise<Response> {
  const fd = new FormData();
  fd.set("event", JSON.stringify({ utc_time: new Date().toISOString(), ...ev }));
  for (const [k, f] of Object.entries(files)) fd.set(k, f);
  return fetchWorker(`https://x/api/runs/${runName}/event`, { method: "POST", body: fd });
}

/** Truncate the control tables and the R2 prefixes. */
export async function resetDb(): Promise<void> {
  const res = await post("/api/admin/reset", {});
  if (res.status !== 200) throw new Error(`reset failed: ${res.status} ${await res.text()}`);
}

/** One query on the test database, on its own connection. */
export async function sql<T = Record<string, any>>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

// Python tests/test_submissions.py `_ENA_ROWS`.
export const ENA_ROWS = [
  { run_accession: "SRR2", secondary_sample_accession: "SRS1", sample_accession: "SAMN1", study_accession: "PRJNA1", secondary_study_accession: "SRP1" },
  { run_accession: "SRR1", secondary_sample_accession: "SRS1", sample_accession: "SAMN1", study_accession: "PRJNA1", secondary_study_accession: "SRP1" },
  { run_accession: "SRR3", secondary_sample_accession: "SRS2", sample_accession: "SAMN2", study_accession: "PRJNA1", secondary_study_accession: "SRP1" },
];
