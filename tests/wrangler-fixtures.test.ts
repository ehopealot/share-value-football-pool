import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => JSON.parse(readFileSync(resolve(root, path), "utf8")) as Record<string, any>;
const sharedFixtureConfiguration = (configuration: Record<string, any>) => {
  const normalized = structuredClone(configuration);
  delete normalized.main;
  delete normalized.define;
  delete normalized.triggers;
  if (normalized.queues) delete normalized.queues.consumers;
  normalized.durable_objects.bindings = normalized.durable_objects.bindings.filter((binding: { name: string }) => binding.name !== "REPLAY_POOL_DO");
  for (const migration of normalized.migrations) migration.new_sqlite_classes = migration.new_sqlite_classes.filter((name: string) => name !== "ReplayPoolDO");
  return normalized;
};

/**
 * The vitest Worker fixture intentionally diverges from the e2e/production-shaped
 * fixture (tests/fixtures/wrangler.test.jsonc) in its slim main, test-only
 * compile-time defines, lack of queue consumers and cron triggers, and extra
 * replay DO identity. The default PoolDO binding and runtime remain the same.
 */
describe("wrangler fixture parity", () => {
  const e2e = read("tests/fixtures/wrangler.test.jsonc");
  const vitest = read("tests/fixtures/wrangler.vitest.jsonc");

  it("keeps every non-divergent field identical between the fixtures", () => {
    expect(sharedFixtureConfiguration(vitest)).toEqual(sharedFixtureConfiguration(e2e));
  });

  it("diverges only in the documented, test-only ways", () => {
    expect(vitest.main).toBe("./main-vitest.ts");
    expect(e2e.main).toBe("../../src/index.ts");
    expect(vitest.define).toEqual({ "globalThis.POOL_PASSWORD_SCRYPT_LOG_N": "10", "globalThis.POOL_OUTBOX_DRAIN_GRACE_MS": "3600000" });
    expect(e2e.define).toBeUndefined();
    expect(vitest.queues?.consumers).toBeUndefined();
    expect(e2e.queues?.consumers).toEqual([{ queue: "office-pool-reborn-test-events", max_batch_size: 10, max_batch_timeout: 5 }]);
    expect(vitest.triggers).toBeUndefined();
    expect(e2e.triggers).toEqual({ crons: ["*/2 * * * *"] });
    expect(vitest.durable_objects.bindings.filter((binding: { name: string }) => binding.name === "REPLAY_POOL_DO")).toEqual([{ name: "REPLAY_POOL_DO", class_name: "ReplayPoolDO" }]);
    expect(vitest.migrations.filter((migration: { new_sqlite_classes: string[] }) => migration.new_sqlite_classes.includes("ReplayPoolDO"))).toEqual([{ tag: "v1", new_sqlite_classes: ["PoolDO", "ReplayPoolDO"] }]);
    expect(e2e.durable_objects.bindings).toEqual([{ name: "POOL_DO", class_name: "PoolDO" }]);
    expect(e2e.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["PoolDO"] }]);
  });
});
