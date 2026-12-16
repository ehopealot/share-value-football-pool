import { cloudflarePool, cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Worker tests use an isolated config directory and never load operator-local dotenv files.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";
process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV = "false";
const workers = { wrangler: { configPath: "./tests/fixtures/wrangler.vitest.jsonc" }, miniflare: { bindings: { POOL_COMMAND_AUTHENTICATOR_KEY: "test-only-command-authenticator-key", SETTLEMENT_SERVICE_TOKEN: "test-only-settlement-token", POOL_PROJECTION_SERVICE_TOKEN: "test-only-projection-token", POOL_BACKUP_SERVICE_TOKEN: "test-only-backup-token", OPS_SERVICE_TOKEN: "test-only-ops-token" } } };
const workerTests = ["tests/worker-pool-smoke.test.ts", "tests/durable/**/*.test.ts", "tests/odds/**/*.test.ts", "tests/worker/registry.test.ts", "tests/worker/create-pool-saga.integration.test.ts", "tests/worker/queue-health.test.ts", "tests/worker/exports.test.ts", "tests/worker/api.test.ts", "tests/worker/espn-matchup.test.ts", "tests/worker/local-fixtures.test.ts", "tests/worker/nfl-season-replay.test.ts", "tests/worker/deterministic-reader-snapshot.test.ts", "tests/worker/t11-admin-api.test.ts", "tests/worker/entry-read.test.ts", "tests/worker/entry-surface.test.ts", "tests/worker/operations-visibility.test.ts", "tests/worker/operational-alerts.test.ts", "tests/worker/settlement-alert-cron.test.ts", "tests/worker/season-closure-reminder-cron.test.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/local/**/*.test.ts", ...workerTests],
          setupFiles: ["tests/setup.ts"]
        }
      },
      {
        test: {
          name: "structure",
          environment: "node",
          include: ["tests/local/**/*.test.ts"],
          setupFiles: ["tests/setup.ts"],
          // These anchors share fixed local process resources and must own them one file at a time.
          fileParallelism: false,
          // `npm test` excludes these heavy build-spawning gates; `test:structure` isolates them, while bare `test:watch` includes them.
          testTimeout: 300_000,
          hookTimeout: 300_000
        }
      },
      {
        plugins: [cloudflareTest(workers)],
        test: {
          name: "workers",
          include: workerTests,
          pool: cloudflarePool(workers),
          setupFiles: ["tests/setup.ts"]
        }
      }
    ]
  }
});
