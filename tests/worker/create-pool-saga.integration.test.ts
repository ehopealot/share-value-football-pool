import { applyD1Migrations, env } from "cloudflare:test";
import migration from "../../src/db/migrations/0001_initial.sql?raw";
import { poolFormatMigration } from "../fixtures/pool-format-migration";
import { beforeEach, describe, expect, it } from "vitest";
import { DurablePoolCommandClient } from "../../src/services/pool-command-client";
import { PoolRegistry } from "../../src/services/pool-registry";
import { authenticatePoolSecret } from "../../src/security/pool-password";
import { createWorkerApp } from "../../src/worker/app";
import { ProjectionConsumer, durableProjectionSnapshotReader } from "../../src/services/projections";

const bindings = env as unknown as { DB: D1Database; POOL_DO: DurableObjectNamespace; REPLAY_POOL_DO: DurableObjectNamespace; POOL_COMMAND_AUTHENTICATOR_KEY: string; POOL_PROJECTION_SERVICE_TOKEN: string };
const base = "http://127.0.0.1";
const request = (path: string, body?: unknown) => new Request(`${base}${path}`, body === undefined ? {} : { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
const appFor = (id: string, survivorCreationEnabled = false) => createWorkerApp({
  db: bindings.DB, pools: bindings.REPLAY_POOL_DO, currentUser: async () => ({ id, name: id }),
  commandAuthenticatorKey: bindings.POOL_COMMAND_AUTHENTICATOR_KEY, allowInsecureLocalAuth: true, survivorCreationEnabled
});
let migrated = false;
beforeEach(async () => {
  if (!migrated) {
    await applyD1Migrations(bindings.DB, [{ name: "0001_initial.sql", queries: migration.split(";\n").filter(Boolean) }, poolFormatMigration]);
    migrated = true;
  }
  await bindings.DB.exec("DELETE FROM membership_projection; DELETE FROM projection_delivery; DELETE FROM projection_state; DELETE FROM odds_ingestion; DELETE FROM pool_registry_command_response; DELETE FROM pool_registry; INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('owner', 'Owner', 'owner@example.test', 1, 0, 0);");
});

describe("real D1-to-PoolDO creation saga", () => {
  it("publishes the same authenticated creation gate used by the mutation", async () => {
    const path = "/api/pools/creation-options";
    const normal = await appFor("owner").fetch(request(path));
    expect(normal.status).toBe(200);
    expect(normal.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await normal.json()).toEqual({ poolTypes: ["share"] });
    const replay = await appFor("owner", true).fetch(request(path));
    expect(await replay.json()).toEqual({ poolTypes: ["share", "survivor"] });
    const anonymous = createWorkerApp({ db: bindings.DB, pools: bindings.POOL_DO, currentUser: async () => null });
    expect((await anonymous.fetch(request(path))).status).toBe(401);
  });
  it("initializes exactly once and replays the same reservation", async () => {
    const registry = new PoolRegistry(bindings.DB, new DurablePoolCommandClient(bindings.POOL_DO), bindings.POOL_COMMAND_AUTHENTICATOR_KEY);
    const input = { slug: `saga-${crypto.randomUUID()}`, creatorId: "owner", creatorName: "Owner", poolName: "Saga Pool", password: "correct-password", idempotencyKey: "create" };
    const created = await registry.create(input);
    expect(created).toMatchObject({ status: "ready", commandVersion: "1", poolType: "share" });
    expect(await registry.create({ ...input, poolType: "share" })).toEqual(created);
    await expect(registry.create({ ...input, poolType: "survivor" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  }, 30_000);

  it("replays a pre-format registry fingerprint and response as Share", async () => {
    const registry = new PoolRegistry(bindings.DB, new DurablePoolCommandClient(bindings.POOL_DO), bindings.POOL_COMMAND_AUTHENTICATOR_KEY);
    const input = { slug: "Legacy-Registry", creatorId: "owner", creatorName: "Owner", poolName: "Legacy Pool", password: "correct-password", idempotencyKey: "legacy" };
    const fingerprint = authenticatePoolSecret(JSON.stringify({ slug: "legacy-registry", creatorId: input.creatorId, creatorName: input.creatorName, poolName: input.poolName, password: input.password }), input.idempotencyKey, bindings.POOL_COMMAND_AUTHENTICATOR_KEY);
    const legacy = { poolId: "legacy-id", slug: "legacy-registry", creatorId: "owner", commandId: "legacy", commandVersion: "1", status: "ready" };
    await bindings.DB.prepare("INSERT INTO pool_registry (pool_id, normalized_slug, do_name, creator_id, status, command_id, created_at) VALUES (?, ?, ?, ?, 'ready', ?, '2026-01-01')").bind(legacy.poolId, legacy.slug, legacy.poolId, legacy.creatorId, legacy.commandId).run();
    await bindings.DB.prepare("INSERT INTO pool_registry_command_response (command_id, normalized_slug, creator_id, initialization_fingerprint, response_json, command_version, created_at) VALUES (?, ?, ?, ?, ?, '1', '2026-01-01')").bind(legacy.commandId, legacy.slug, legacy.creatorId, fingerprint, JSON.stringify(legacy)).run();
    for (const poolType of [undefined, "share"] as const) expect(await registry.create({ ...input, poolType })).toEqual({ ...legacy, poolType: "share" });
    await expect(registry.create({ ...input, poolType: "survivor" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });

  it("resumes an interrupted exact reservation without creating a second pool", async () => {
    const input = { slug: "recover-survivor", creatorId: "owner", creatorName: "Owner", poolName: "Recover Pool", password: "correct-password", idempotencyKey: "recover", poolType: "survivor" } as const;
    const commands = new DurablePoolCommandClient(bindings.REPLAY_POOL_DO);
    const poolId = crypto.randomUUID();
    const initializing = { poolId, slug: input.slug, creatorId: input.creatorId, commandId: input.idempotencyKey, commandVersion: "0", status: "initializing", poolType: input.poolType };
    const fingerprint = authenticatePoolSecret(JSON.stringify({ slug: input.slug, creatorId: input.creatorId, creatorName: input.creatorName, poolName: input.poolName, password: input.password, poolType: input.poolType }), input.idempotencyKey, bindings.POOL_COMMAND_AUTHENTICATOR_KEY);
    await bindings.DB.prepare("INSERT INTO pool_registry (pool_id, normalized_slug, do_name, creator_id, status, command_id, created_at, pool_type) VALUES (?, ?, ?, ?, 'initializing', ?, '2026-01-01T00:00:00.000Z', 'survivor')").bind(poolId, input.slug, poolId, input.creatorId, input.idempotencyKey).run();
    await bindings.DB.prepare("INSERT INTO pool_registry_command_response (command_id, normalized_slug, creator_id, initialization_fingerprint, response_json, command_version, created_at) VALUES (?, ?, ?, ?, ?, '0', '2026-01-01T00:00:00.000Z')").bind(input.idempotencyKey, input.slug, input.creatorId, fingerprint, JSON.stringify(initializing)).run();
    // The DO committed before the first D1 finalization was interrupted.
    await commands.initializePool({ ...input, poolId, commandId: input.idempotencyKey });
    const enabled = new PoolRegistry(bindings.DB, commands, bindings.POOL_COMMAND_AUTHENTICATOR_KEY, true);
    await expect(enabled.create({ ...input, password: "changed-password" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await enabled.create(input)).toEqual({ ...initializing, status: "ready", commandVersion: "1" });
    expect(await enabled.create(input)).toEqual({ ...initializing, status: "ready", commandVersion: "1" });
  });

  it("gates creation without reserving slugs and keeps a mixed Home directory discovery-only", async () => {
    const survivor = { slug: "foundation-survivor", poolName: "Survivor Pool", password: "correct-password", idempotencyKey: "survivor-mixed", poolType: "survivor" };
    const share = { ...survivor, slug: "foundation-share", poolName: "Share Pool", idempotencyKey: "share-mixed", poolType: "share" };
    const off = appFor("owner"); const on = appFor("owner", true);
    const disabled = await off.fetch(request("/api/pools", survivor));
    expect(disabled.status).toBe(403);
    expect(await disabled.json()).toEqual({ code: "POOL_FORMAT_DISABLED" });
    expect(await bindings.DB.prepare("SELECT pool_id FROM pool_registry WHERE normalized_slug = ?").bind(survivor.slug).first()).toBeNull();
    expect(await (await on.fetch(request("/api/pools", { ...survivor, poolType: "picks" }))).json()).toEqual({ code: "INVALID_REQUEST" });
    const created = [] as { poolId: string; commandVersion: string; poolType: string }[];
    for (const input of [survivor, share]) {
      const response = await on.fetch(request("/api/pools", input));
      expect(response.status, await response.clone().text()).toBe(201);
      const record = await response.json<typeof created[number]>();
      expect(record.poolType).toBe(input.poolType);
      created.push(record);
      const consumer = new ProjectionConsumer(bindings.DB, durableProjectionSnapshotReader(bindings.REPLAY_POOL_DO, bindings.POOL_PROJECTION_SERVICE_TOKEN));
      await consumer.consume({ eventId: input.idempotencyKey, version: record.commandVersion, eventType: "CommandApplied", payload: { poolId: record.poolId, actorId: "owner", memberId: "owner", commandId: input.idempotencyKey, commandType: "InitializePool" } });
    }
    expect(await (await off.fetch(request("/api/pools", survivor))).json()).toEqual(created[0]);
    expect(await (await off.fetch(request("/api/pools", { ...survivor, poolType: "share" }))).json()).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await (await off.fetch(request("/api/pools", { ...share, poolType: "survivor" }))).json()).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await (await off.fetch(request("/api/pools"))).json()).toEqual({ memberships: [expect.objectContaining({ slug: share.slug, poolType: "share" }), expect.objectContaining({ slug: survivor.slug, poolType: "survivor" })] });
    const read = (slug: string, path: string) => request(`/api/p/${slug}/${path}`);
    expect(await (await off.fetch(read(survivor.slug, "gate"))).json()).toMatchObject({ membership: "member", poolType: "survivor" });
    expect(await (await off.fetch(read(survivor.slug, "survivor/view"))).json()).toMatchObject({ pool: { poolType: "survivor" }, activeSeason: null, nextDraftSeason: null });
    for (const path of ["view", "standings", "odds", "export"]) expect(await (await off.fetch(read(survivor.slug, path))).json()).toEqual({ code: "WRONG_POOL_FORMAT" });
    expect(await (await off.fetch(read(share.slug, "survivor/view"))).json()).toEqual({ code: "WRONG_POOL_FORMAT" });
    await bindings.DB.prepare("INSERT INTO membership_projection (pool_id, user_id, pool_name, role, status, projection_version) VALUES (?, 'outsider', 'Forged', 'commissioner', 'active', '1')").bind(created[0].poolId).run();
    expect((await appFor("outsider").fetch(read(survivor.slug, "survivor/view"))).status).toBe(403);
  }, 30_000);
});

it.each(["share", "survivor"] as const)("returns a retryable HTTP response after lost %s initialization, then recovers the same pool", async poolType => {
  const real = bindings.REPLAY_POOL_DO;
  let dropped = false;
  const pools = {
    idFromName: (id: string) => real.idFromName(id),
    get: (id: DurableObjectId) => ({ fetch: async (...args: Parameters<DurableObjectStub["fetch"]>) => {
      const response = await real.get(id).fetch(...args);
      if (!dropped) {
        expect(response.status).toBe(200);
        dropped = true;
        await response.text();
        throw new Error("Lost committed initialization response");
      }
      return response;
    } })
  } as DurableObjectNamespace;
  const app = createWorkerApp({ db: bindings.DB, pools, currentUser: async () => ({ id: "owner", name: "owner" }),
    commandAuthenticatorKey: bindings.POOL_COMMAND_AUTHENTICATOR_KEY, allowInsecureLocalAuth: true, survivorCreationEnabled: poolType === "survivor" });
  const body = { slug: `retry-${poolType}`, poolName: "Retry pool", password: "correct-password", idempotencyKey: "retry-http", ...(poolType === "survivor" ? { poolType } : {}) };
  const create = () => app.fetch(request("/api/pools", body));
  expect((await create()).status).toBe(503);
  expect(dropped).toBe(true);
  const reservation = await bindings.DB.prepare("SELECT pool_id, status FROM pool_registry WHERE command_id=?").bind(body.idempotencyKey).first<{ pool_id: string; status: string }>();
  expect(reservation?.status).toBe("initializing");
  const retry = await create();
  expect(retry.status).toBe(503);
  expect(await retry.json()).toEqual({ code: "POOL_INITIALIZING" });
  await bindings.DB.prepare("UPDATE pool_registry_command_response SET created_at=? WHERE command_id=?").bind(new Date(Date.now() - 61_000).toISOString(), body.idempotencyKey).run();
  const ready = await create();
  expect(ready.status).toBe(201);
  expect(await ready.json()).toMatchObject({ poolId: reservation?.pool_id, status: "ready", poolType });
  expect(await (await app.fetch(request(`/api/p/${body.slug}/gate`))).json()).toMatchObject({ membership: "member", poolType });
});
