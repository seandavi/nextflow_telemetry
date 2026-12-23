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
          bindings: { ALLOW_RESET: "true", API_TOKEN: "test-token" },
          // `just worker-db`; CI points this at its service container the same way.
          hyperdrives: {
            HYPERDRIVE: process.env.CF_TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:55433/nf_cf_test",
          },
        },
      },
    },
  },
});
