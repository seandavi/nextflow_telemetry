/**
 * RunDO — frozen (ADR-0014, #443). Deadlines are Cron Triggers on Postgres now (#444).
 *
 * The class stays exported and bound until M10 (#380) deletes it. It has no methods
 * callers can reach and its only entry point is a pending alarm from the ADR-0013 design:
 * that alarm clears its storage and does nothing else. It must not touch ControlDO. The
 * M8 export reads that state as it was at deploy time, and a presumed-dead closure fired
 * after deploy would be loaded into Postgres as if it were real.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

export class RunDO extends DurableObject<Env> {
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
