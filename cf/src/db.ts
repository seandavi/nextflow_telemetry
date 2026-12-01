/**
 * Postgres through Hyperdrive (ADR-0014): the connection, the transaction wrapper and the
 * coercions that turn untrusted event values into column values.
 *
 * Hyperdrive pools in transaction mode, so nothing here (or anywhere in src/) may keep session
 * state: no named prepared statements, session settings, session locks, notifications or temp tables.
 */
import { Client, types } from "pg";
import type { Env } from "./types";

// count(*) and sum() come back as int8 strings; every count here fits in a double.
types.setTypeParser(types.builtins.INT8, (v: string) => Number(v));

const INT4_MIN = -(2 ** 31);
const INT4_MAX = 2 ** 31 - 1;

/** One client per request (Cloudflare's Hyperdrive guidance); Hyperdrive owns the pool. */
export async function connect(env: Pick<Env, "HYPERDRIVE">): Promise<Client> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  return client;
}

/** BEGIN … COMMIT on `db`; ROLLBACK (errors swallowed) and rethrow on failure. */
export async function tx<T>(db: Client, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await fn();
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/** Strings, and numbers (not booleans) as text, with NUL removed (Postgres text rejects it); else null. Python `_str`. */
export function pgText(v: unknown): string | null {
  if (typeof v === "string") return v.replaceAll("\x00", "");
  if (typeof v === "number") return String(v);
  return null;
}

/** Finite numbers (not booleans, not strings) truncated toward zero, inside int4; else null. Python `_int`. */
export function pgInt(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const n = Math.trunc(v);
  return n >= INT4_MIN && n <= INT4_MAX ? n : null;
}

/** Finite numbers, and non-empty numeric strings, as numbers; else null (event_archive's try_cast). */
export function pgFloat(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A string or number that `new Date()` parses, as `toISOString()`; else null. */
export function pgTime(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** JSON text for a `$n::jsonb` parameter, with NUL removed from every string value (jsonb rejects \u0000). */
export function pgJson(v: unknown): string {
  return JSON.stringify(v ?? null, (_k, x) => (typeof x === "string" ? x.replaceAll("\x00", "") : x));
}
