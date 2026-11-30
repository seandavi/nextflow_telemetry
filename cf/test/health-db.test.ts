/**
 * GET /health/db (#442). The HYPERDRIVE binding points at a closed port in
 * vitest.config.ts, so the route must answer 503 the same way on every machine.
 * The 200 path is proven against staging at rollout, not here.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("health/db", () => {
  for (const path of ["/api/health/db", "/health/db"]) {
    it(`${path} answers 503 without driver detail when the database is unreachable`, async () => {
      const res = await SELF.fetch(`https://x${path}`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ database: "error" });
    });
  }

  it("/api/health is unchanged", async () => {
    const res = await SELF.fetch("https://x/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: "App Started", status: "Healthy", database: "Connected" });
  });
});
