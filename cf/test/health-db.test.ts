/**
 * GET /health/db (#442, #443). The HYPERDRIVE binding points at the test database
 * (vitest.config.ts), so the 200 path runs here; the 503 path swaps in a closed port.
 */
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { sql } from "./support";

describe("health/db", () => {
  for (const path of ["/api/health/db", "/health/db"]) {
    it(`${path} answers 200 with the Alembic revision`, async () => {
      const res = await SELF.fetch(`https://x${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ database: "ok", alembic_revision: "e5f2b8c4" });
    });

    it(`${path} answers 503 without driver detail when the database is unreachable`, async () => {
      const ctx = createExecutionContext();
      const hyperdrive = { connectionString: "postgresql://postgres:postgres@127.0.0.1:1/postgres" };
      const res = await worker.fetch(new Request(`https://x${path}`), { ...env, HYPERDRIVE: hyperdrive }, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ database: "error" });
    });
  }

  it("answers 503 when alembic_version is empty (after a downgrade to base)", async () => {
    const [{ version_num }] = await sql(`delete from alembic_version returning version_num`);
    try {
      const res = await SELF.fetch("https://x/api/health/db");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ database: "error" });
    } finally {
      await sql(`insert into alembic_version (version_num) values ($1)`, [version_num]);
    }
  });

  it("/api/health is unchanged", async () => {
    const res = await SELF.fetch("https://x/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: "App Started", status: "Healthy", database: "Connected" });
  });
});
