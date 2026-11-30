import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    poolOptions: {
      workers: {
        singleWorker: true,
        // The lifecycle suite is one narrative: each test picks up the corpus
        // the previous one left behind. Per-test storage rollback would undo it.
        isolatedStorage: false,
        wrangler: { configPath: "./wrangler.jsonc" },
        // The lifecycle suite resets between narratives; production has it off.
        miniflare: {
          bindings: { ALLOW_RESET: "true" },
          // /health/db must fail the same way on every machine (#442): nothing listens on port 1.
          hyperdrives: { HYPERDRIVE: "postgresql://postgres:postgres@127.0.0.1:1/postgres" },
        },
      },
    },
  },
});
