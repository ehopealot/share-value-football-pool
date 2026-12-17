import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PoolCommand } from "../../src/durable/pool-commands";
import { migrateAdditivePoolStorage } from "../../src/durable/schema";
import { PoolDO } from "../../src/durable/pool-do";
import { ReadPoolView, ReadSurvivorPoolView } from "../../src/contracts/http";
import { NFL_REPLAY_START } from "../../src/platform/local-replay-clock";
import { authenticatePoolSecret } from "../../src/security/pool-password";
import initialD1 from "../../src/db/migrations/0001_initial.sql?raw";

const { POOL_DO: pools, REPLAY_POOL_DO: replayPools, DB: db, POOL_COMMAND_AUTHENTICATOR_KEY: authenticator } = env as unknown as { POOL_DO: DurableObjectNamespace; REPLAY_POOL_DO: DurableObjectNamespace; DB: D1Database; POOL_COMMAND_AUTHENTICATOR_KEY: string };
const send = async (slug: string, command: PoolCommand, namespace = pools) => {
  const response = await namespace.get(namespace.idFromName(slug)).fetch("https://pool.test/command", { method: "POST", body: JSON.stringify(command) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

describe("PoolDO authority", () => {
  it("keeps legacy InitializePool fingerprints and strict Share reads after format migration", async () => {
    const slug = `legacy-format-${crypto.randomUUID()}`;
    const command = { type: "InitializePool", commandId: "init", poolId: slug, slug, creatorId: "owner", creatorName: "Owner", poolName: "Legacy", password: "correct-password" } as const;
    const initialized = await send(slug, command);
    await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      // Old installations contain neither column; the initialization replay remains untouched.
      sql.exec("ALTER TABLE pool DROP COLUMN pool_type; ALTER TABLE season DROP COLUMN nfl_season_year");
      migrateAdditivePoolStorage(sql);
      migrateAdditivePoolStorage(sql);
      expect(sql.exec("SELECT pool_type FROM pool").one()).toEqual({ pool_type: "share" });
      expect(sql.exec("SELECT request_json FROM processed_command WHERE id = 'init'").one().request_json).toBe(JSON.stringify({ ...command, password: authenticatePoolSecret(command.password, command.commandId, authenticator) }));
      sql.exec("UPDATE processed_command SET expires_at = '1970-01-01T00:00:00.000Z' WHERE id = 'init'");
    });
    await send(slug, { type: "ReadPoolView", commandId: "purge-expired", actorId: "owner" });
    expect(await send(slug, { ...command, poolType: "share" })).toEqual(initialized);
    expect((await send(slug, { ...command, poolType: "survivor" })).body).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await send(`${slug}-unknown`, { ...command, poolType: "picks" } as unknown as PoolCommand)).body).toEqual({ code: "INVALID_COMMAND" });
    expect(ReadPoolView.safeParse((await send(slug, { type: "ReadPoolView", commandId: "read-share", actorId: "owner" })).body).success).toBe(true);
    expect((await send(slug, { type: "CreateSeason", commandId: "wrong-season", actorId: "owner", seasonId: "s1", label: "2026", nflSeasonYear: 2026 })).body).toEqual({ code: "WRONG_POOL_FORMAT" });
  });

  it("lets members join an ordinary Survivor pool before drafting or opening a season", async () => {
    const slug = `preseason-${crypto.randomUUID()}`;
    const password = "correct-password";
    const init = await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolType: "survivor", poolName: "Survivor", creatorId: "owner", creatorName: "Owner", password });
    expect(init.body).toMatchObject({ status: "ready" });
    await send(slug, { type: "JoinPool", commandId: "join", actorId: "member", displayName: "Member", password });
    const view = await send(slug, { type: "ReadSurvivorPoolView", commandId: "view", actorId: "member" });
    expect(view.body).toMatchObject({ activeSeason: null, nextDraftSeason: null, currentMember: { memberId: "member" } });
  });

  it("pins Survivor metadata without accepting Share commands or unverified lifecycle transitions", async () => {
    await applyD1Migrations(db, [{ name: "0001_initial.sql", queries: initialD1.split(";\n").filter(Boolean) }]);
    const slug = `survivor-format-${crypto.randomUUID()}`;
    const survivor = (command: PoolCommand) => send(slug, command, replayPools);
    const init = { type: "InitializePool", commandId: "init", poolId: slug, slug, poolType: "survivor", poolName: "Survivor", creatorId: "owner", creatorName: "Owner", password: "correct-password" } as const;
    const initialized = await survivor(init);
    expect(initialized.body).toEqual({ commandVersion: "1", status: "ready" });
    expect(await survivor(init)).toEqual(initialized);
    expect((await survivor({ ...init, poolType: undefined })).body).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    const view = { type: "ReadSurvivorPoolView", commandId: "read", actorId: "owner" } as const;
    const empty = ReadSurvivorPoolView.parse((await survivor(view)).body);
    expect(empty).toMatchObject({ pool: { poolType: "survivor" }, activeSeason: null, nextDraftSeason: null });
    expect(empty.pool).not.toHaveProperty("maxSideBetMicros");
    expect(empty.currentMember).not.toHaveProperty("seasonBalances");
    expect((await survivor({ ...view, actorId: "member" })).body).toEqual({ code: "FORBIDDEN" });
    const draft = { type: "CreateSeason", commandId: "draft", actorId: "owner", seasonId: "s1", label: "Week one", nflSeasonYear: 2026 } as const;
    expect((await survivor({ ...draft, nflSeasonYear: undefined })).body).toEqual({ code: "NFL_SEASON_YEAR_REQUIRED" });
    expect((await survivor({ ...draft, defaultOrder: { mode: "shares", amountMicros: "1" } })).body).toEqual({ code: "WRONG_POOL_FORMAT" });
    expect((await survivor(draft)).body).toEqual({ commandVersion: "2" });
    expect((await survivor({ ...draft, nflSeasonYear: 2027 })).body).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await survivor({ type: "OpenSeason", commandId: "open", actorId: "owner", seasonId: "s1" })).body).toEqual({ code: "NFL_SCHEDULE_UNVERIFIED" });
    expect((await survivor({ type: "CloseSeason", commandId: "close", actorId: "owner", seasonId: "s1", reason: "attempted manual closure" })).body).toEqual({ code: "WRONG_POOL_FORMAT" });
    await survivor({ type: "JoinPool", commandId: "join", actorId: "member", displayName: "Member", password: init.password });
    expect((await survivor({ ...view, actorId: "member" })).body).toMatchObject({ nextDraftSeason: { id: "s1", rulesetVersion: "SURVIVOR_V1", nflSeasonYear: 2026, state: "draft", createdAt: NFL_REPLAY_START }, currentMember: { memberId: "member", role: "member" } });
    for (const command of [
      { type: "ReadPoolView" }, { type: "ReadStandings" }, { type: "ReadActivity" }, { type: "ReadSeasonHistory", seasonId: "s1" },
      { type: "ReadWagers" }, { type: "ReadMyWagers" }, { type: "ReadAuditExport" }, { type: "ProbePlacementReplay", placement: null },
      { type: "QuoteShareOrder", seasonId: "s1", memberId: "owner", mode: "shares", amountMicros: "1000000" },
      { type: "ConfirmSuperBowl", seasonId: "s1", eventId: "event" }, { type: "VoidWager", wagerId: "wager", reason: "void" },
      { type: "UpdatePoolSettings", maxSideBetMicros: "1000000" }
    ] as const) expect((await survivor({ ...command, commandId: `wrong-${command.type}`, actorId: "owner" })).body).toEqual({ code: "WRONG_POOL_FORMAT" });
    await survivor({ type: "SuspendMember", commandId: "suspend", actorId: "owner", memberId: "member" });
    expect((await survivor({ ...view, actorId: "member" })).body).toEqual({ code: "SUSPENDED" });
    await runInDurableObject(replayPools.get(replayPools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      for (const table of ["share_account", "share_order", "ledger_entry", "season_super_bowl_reconciliation"]) expect(sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
      expect(sql.exec("SELECT ruleset_version, nfl_season_year, state, opened_at, closed_at FROM season").one()).toEqual({ ruleset_version: "SURVIVOR_V1", nfl_season_year: 2026, state: "draft", opened_at: null, closed_at: null });
    });
  });

  it("runs startup migration twice over populated legacy wager and settlement tables", async () => {
    const slug = `parlay-migration-${crypto.randomUUID()}`;
    await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Migration", creatorId: "owner", creatorName: "Owner", password: "correct-password" });
    const migrated = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE wager");
      sql.exec("DROP TABLE settlement");
      sql.exec("CREATE TABLE wager (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, owner_id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('straight','teaser')), risk_micros TEXT NOT NULL, accepted_odds INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','won','lost','refunded')), ruleset_version TEXT NOT NULL, settled_result_version TEXT, confirmed_at TEXT NOT NULL)");
      sql.exec("CREATE TABLE settlement (id TEXT PRIMARY KEY, wager_id TEXT NOT NULL, result_version TEXT NOT NULL, outcome TEXT NOT NULL, return_micros TEXT NOT NULL, profit_micros TEXT NOT NULL, source_result_json TEXT NOT NULL, reversal_of TEXT, actor_id TEXT NOT NULL DEFAULT 'system', reason TEXT, created_at TEXT NOT NULL)");
      sql.exec("INSERT INTO wager (rowid,id,season_id,owner_id,type,risk_micros,accepted_odds,status,ruleset_version,settled_result_version,confirmed_at) VALUES (3,'legacy-straight','s1','owner','straight','1000000',100,'open','SHARE_POOL_2026_V1',NULL,'2026-01-01T00:00:00.000Z'),(17,'legacy-seven','s1','owner','teaser','1000000',800,'won','SHARE_POOL_2026_V1','rv','2026-01-01T00:00:00.000Z')");
      for (let index = 0; index < 7; index++) {
        sql.exec("INSERT INTO wager_leg (id,wager_id,event_id,league,canonical_book,retrieved_at,policy_version,offer_version,market,selection,original_line,original_odds,teaser_adjustment,adjusted_line,event_starts_at) VALUES (?, 'legacy-seven', ?, 'nfl','DraftKings','2026-01-01T00:00:00.000Z','CANONICAL_BOOKS_2026_V1','v1','spread','home','-3',-110,'6','3','2026-01-02T00:00:00.000Z')", `legacy-seven:${index}`, `event-${index}`);
        sql.exec("INSERT INTO wager_leg_snapshot (wager_leg_id,home_team,away_team) VALUES (?, 'Home', 'Away')", `legacy-seven:${index}`);
      }
      sql.exec("INSERT INTO settlement (id,wager_id,result_version,outcome,return_micros,profit_micros,source_result_json,reversal_of,actor_id,reason,created_at) VALUES ('settled','legacy-seven','rv','win','9000000','8000000','[]',NULL,'system',NULL,'2026-01-03T00:00:00.000Z')");
      sql.exec("INSERT INTO wager_quote (actor_id,quote_key,fingerprint,wager_id,kind,terms_json,command_version,snapshot_json,created_at) VALUES ('owner','legacy-quote','fingerprint','legacy-seven','teaser','{}','1','{}','2026-01-01T00:00:00.000Z')");
      sql.exec("INSERT INTO processed_command (id,type,actor_id,request_json,response_json,expires_at) VALUES ('legacy-command','PlaceTeaserWager','owner','{}','{}','2099-01-01T00:00:00.000Z')");
      const snapshot = () => ({
        wagers: [...sql.exec("SELECT rowid,* FROM wager ORDER BY rowid")],
        legs: [...sql.exec("SELECT rowid,* FROM wager_leg WHERE wager_id='legacy-seven' ORDER BY rowid")],
        legSnapshots: [...sql.exec("SELECT rowid,* FROM wager_leg_snapshot WHERE wager_leg_id LIKE 'legacy-seven:%' ORDER BY rowid")],
        settlement: [...sql.exec("SELECT rowid,* FROM settlement ORDER BY rowid")],
        quote: [...sql.exec("SELECT rowid,* FROM wager_quote WHERE quote_key='legacy-quote' ORDER BY rowid")],
        command: [...sql.exec("SELECT rowid,* FROM processed_command WHERE id='legacy-command' ORDER BY rowid")]
      });
      const before = snapshot();
      new PoolDO(state, {});
      const first = snapshot();
      new PoolDO(state, {});
      return { before, first, second: snapshot(), ddl: [...sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='wager'")][0]!.sql };
    });
    const withoutNewSettlementColumn = (snapshot: typeof migrated.first) => ({
      ...snapshot,
      settlement: snapshot.settlement.map(({ settled_odds: _settledOdds, ...row }) => row)
    });
    expect(withoutNewSettlementColumn(migrated.first)).toEqual(migrated.before);
    expect(migrated.first.settlement.map((row) => row.settled_odds)).toEqual([null]);
    expect(migrated.second).toEqual(migrated.first);
    expect(migrated.ddl).toContain("'parlay'");
    await expect(runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO wager VALUES ('parlay','s1','owner','parlay','1000000',250,'open','PARLAY_2026_V1',NULL,'2026-01-01T00:00:00.000Z')");
      expect(() => state.storage.sql.exec("INSERT INTO wager VALUES ('bad-type','s1','owner','unknown','1000000',100,'open','x',NULL,'2026-01-01T00:00:00.000Z')")).toThrow();
      expect(() => state.storage.sql.exec("INSERT INTO wager VALUES ('bad-status','s1','owner','straight','1000000',100,'pending','x',NULL,'2026-01-01T00:00:00.000Z')")).toThrow();
    })).resolves.toBeUndefined();
  }, 90_000);

  it("rebuilds a deployed 4000-bound commissioner rules CHECK to 20000 without losing pool state", async () => {
    const slug = `rules-limit-migration-${crypto.randomUUID()}`;
    await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Rules limit", creatorId: "owner", creatorName: "Owner", password: "correct-password" });
    const migrated = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      // Recreate the exact deployed shape: the shipped table with its original 4000-bound rules CHECK.
      const deployed = [...sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pool'")][0]!.sql;
      sql.exec("ALTER TABLE pool RENAME TO pool_deployed_original");
      sql.exec(deployed.replace("BETWEEN 1 AND 20000)", "BETWEEN 1 AND 4000)"));
      sql.exec("INSERT INTO pool SELECT * FROM pool_deployed_original");
      sql.exec("DROP TABLE pool_deployed_original");
      sql.exec("UPDATE pool SET commissioner_rules = 'Legacy rules.', commissioner_notice = 'KEEP ME', password_version = 3, signups_open = 0, max_side_bet_micros = '2500000', active_season_id = 'season-pointer', command_version = '42'");
      const before = [...sql.exec("SELECT * FROM pool")];
      new PoolDO(state, {});
      const after = [...sql.exec("SELECT * FROM pool")];
      const ddl = [...sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pool'")][0]!.sql;
      new PoolDO(state, {});
      const ddlTwo = [...sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pool'")][0]!.sql;
      const leftover = [...sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='pool_rules_limit_migration'")].length;
      sql.exec("UPDATE pool SET commissioner_rules = ?", "x".repeat(20000));
      const stored = [...sql.exec<{ rules: string }>("SELECT commissioner_rules AS rules FROM pool")].map((row) => row.rules.length);
      let rejectedNewBound = false;
      try { sql.exec("UPDATE pool SET commissioner_rules = ?", "y".repeat(20001)); } catch { rejectedNewBound = true; }
      return { before, after, ddl, ddlTwo, leftover, stored, rejectedNewBound };
    });
    expect(migrated.after).toEqual(migrated.before);
    expect(migrated.ddl).toContain("BETWEEN 1 AND 20000");
    expect(migrated.ddl).not.toContain("BETWEEN 1 AND 4000)");
    expect(migrated.ddlTwo).toBe(migrated.ddl);
    expect(migrated.leftover).toBe(0);
    expect(migrated.stored).toEqual([20000]);
    expect(migrated.rejectedNewBound).toBe(true);
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "long-rules", actorId: "owner", commissionerRules: "z".repeat(20000) })).body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, { type: "ReadPoolView", commandId: "read-rules", actorId: "owner" })).body).toMatchObject({ pool: { commissionerRules: "z".repeat(20000), commissionerNotice: "KEEP ME" } });
  }, 90_000);

  it("repairs historical created_at values deterministically across legacy and current schemas", async () => {
    const slug = `created-at-${crypto.randomUUID()}`;
    const initialize: PoolCommand = { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Created at Pool", creatorId: "owner", creatorName: "Owner", password: "correct-password" };
    await send(slug, initialize);

    const legacyRows = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE season");
      sql.exec("CREATE TABLE season (id TEXT PRIMARY KEY, label TEXT NOT NULL, state TEXT NOT NULL, opened_at TEXT, closed_at TEXT, close_reason TEXT, float_micros TEXT NOT NULL, notional_micros TEXT NOT NULL, default_mode TEXT, default_amount_micros TEXT, command_version TEXT NOT NULL)");
      sql.exec("INSERT INTO season (id, label, state, opened_at, closed_at, float_micros, notional_micros, command_version) VALUES ('draft', 'Draft', 'draft', NULL, NULL, '0', '0', '0'), ('active', 'Active', 'active', '2026-01-02T00:00:00.000Z', NULL, '0', '0', '0'), ('closed-b', 'Closed B', 'closed', NULL, '2026-02-01T00:00:00.000Z', '0', '0', '0'), ('closed-a', 'Closed A', 'closed', NULL, '2026-02-01T00:00:00.000Z', '0', '0', '0')");
      sql.exec("UPDATE pool SET active_season_id = 'active'");
      migrateAdditivePoolStorage(sql);
      const firstPass = [...sql.exec<{ id: string; created_at: string; ruleset_version: string }>("SELECT id, created_at, ruleset_version FROM season ORDER BY id")];
      migrateAdditivePoolStorage(sql);
      return { columns: [...sql.exec<{ name: string }>("PRAGMA table_info(season)")], firstPass, secondPass: [...sql.exec<{ id: string; created_at: string; ruleset_version: string }>("SELECT id, created_at, ruleset_version FROM season ORDER BY id")] };
    });
    expect(legacyRows.columns).toContainEqual(expect.objectContaining({ name: "created_at" }));
    expect(legacyRows.columns).toContainEqual(expect.objectContaining({ name: "ruleset_version" }));
    expect(legacyRows.firstPass).toEqual([
      { id: "active", created_at: "2026-01-02T00:00:00.000Z", ruleset_version: "SHARE_POOL_2026_V1" },
      { id: "closed-a", created_at: "2026-02-01T00:00:00.000Z", ruleset_version: "SHARE_POOL_2026_V1" },
      { id: "closed-b", created_at: "2026-02-01T00:00:00.000Z", ruleset_version: "SHARE_POOL_2026_V1" },
      { id: "draft", created_at: "1970-01-01T00:00:00.000Z", ruleset_version: "SHARE_POOL_2026_V1" }
    ]);
    expect(legacyRows.secondPass).toEqual(legacyRows.firstPass);

    const repairedRows = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE season SET created_at = NULL WHERE id = 'active'; UPDATE season SET created_at = '' WHERE id = 'draft'");
      migrateAdditivePoolStorage(sql);
      const firstPass = [...sql.exec<{ id: string; created_at: string }>("SELECT id, created_at FROM season WHERE id IN ('active', 'draft') ORDER BY id")];
      migrateAdditivePoolStorage(sql);
      return { firstPass, secondPass: [...sql.exec<{ id: string; created_at: string }>("SELECT id, created_at FROM season WHERE id IN ('active', 'draft') ORDER BY id")] };
    });
    expect(repairedRows.firstPass).toEqual([
      { id: "active", created_at: "2026-01-02T00:00:00.000Z" },
      { id: "draft", created_at: "1970-01-01T00:00:00.000Z" }
    ]);
    expect(repairedRows.secondPass).toEqual(repairedRows.firstPass);

    const view = (await send(slug, { type: "ReadPoolView", commandId: "ordered-read", actorId: "owner" })).body;
    expect(view).toMatchObject({
      activeSeason: { id: "active", createdAt: "2026-01-02T00:00:00.000Z", rulesetVersion: "SHARE_POOL_2026_V1" },
      nextDraftSeason: { id: "draft", createdAt: "1970-01-01T00:00:00.000Z", rulesetVersion: "SHARE_POOL_2026_V1" },
      latestClosedSeason: { id: "closed-a", createdAt: "2026-02-01T00:00:00.000Z", rulesetVersion: "SHARE_POOL_2026_V1" }
    });

    const coldSlug = `created-at-cold-${crypto.randomUUID()}`;
    await send(coldSlug, { ...initialize, commandId: "cold-init", poolId: coldSlug, slug: coldSlug });
    await send(coldSlug, { type: "CreateSeason", commandId: "new-season", actorId: "owner", seasonId: "new", label: "New" });
    const coldRows = await runInDurableObject(pools.get(pools.idFromName(coldSlug)), (_instance, state) => [...state.storage.sql.exec<{ id: string; created_at: string; ruleset_version: string }>("SELECT id, created_at, ruleset_version FROM season WHERE id = 'new'")]);
    expect(coldRows).toEqual([{ id: "new", created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), ruleset_version: "SHARE_POOL_2026_V1" }]);
  }, 90_000);

  it("upgrades legacy message-board rows with a false announcement marker", async () => {
    const slug = `board-announcement-schema-${crypto.randomUUID()}`;
    const initialize: PoolCommand = { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Board schema", creatorId: "owner", creatorName: "Owner", password: "correct-password" };
    await send(slug, initialize);
    const migrated = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE message_board_entry");
      sql.exec("CREATE TABLE message_board_entry (id TEXT PRIMARY KEY, parent_post_id TEXT, author_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, activity_at TEXT NOT NULL)");
      sql.exec("INSERT INTO message_board_entry VALUES ('legacy-post', NULL, 'owner', 'Legacy post', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
      migrateAdditivePoolStorage(sql);
      const firstPass = [...sql.exec<{ id: string; is_announcement: number }>("SELECT id, is_announcement FROM message_board_entry")];
      migrateAdditivePoolStorage(sql);
      return { columns: [...sql.exec<{ name: string }>("PRAGMA table_info(message_board_entry)")], firstPass, secondPass: [...sql.exec<{ id: string; is_announcement: number }>("SELECT id, is_announcement FROM message_board_entry")] };
    });
    expect(migrated.columns).toContainEqual(expect.objectContaining({ name: "is_announcement" }));
    expect(migrated.firstPass).toEqual([{ id: "legacy-post", is_announcement: 0 }]);
    expect(migrated.secondPass).toEqual(migrated.firstPass);
  }, 90_000);

  it("upgrades legacy pools with a null commissioner notice", async () => {
    const slug = `notice-schema-${crypto.randomUUID()}`;
    const initialize: PoolCommand = { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Notice schema", creatorId: "owner", creatorName: "Owner", password: "correct-password" };
    await send(slug, initialize);
    const migrated = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE pool RENAME TO legacy_pool");
      sql.exec("CREATE TABLE pool (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, commissioner_id TEXT NOT NULL, password_hash TEXT NOT NULL, password_version INTEGER NOT NULL, signups_open INTEGER NOT NULL, max_side_bet_micros TEXT NOT NULL DEFAULT '800000000', active_season_id TEXT, command_version TEXT NOT NULL)");
      sql.exec("INSERT INTO pool (id, slug, name, commissioner_id, password_hash, password_version, signups_open, max_side_bet_micros, active_season_id, command_version) SELECT id, slug, name, commissioner_id, password_hash, password_version, signups_open, max_side_bet_micros, active_season_id, command_version FROM legacy_pool");
      sql.exec("DROP TABLE legacy_pool");
      migrateAdditivePoolStorage(sql);
      const firstPass = [...sql.exec<{ commissioner_notice: string | null }>("SELECT commissioner_notice FROM pool")];
      migrateAdditivePoolStorage(sql);
      return { columns: [...sql.exec<{ name: string }>("PRAGMA table_info(pool)")], firstPass, secondPass: [...sql.exec<{ commissioner_notice: string | null }>("SELECT commissioner_notice FROM pool")] };
    });
    expect(migrated.columns).toContainEqual(expect.objectContaining({ name: "commissioner_notice" }));
    expect(migrated.firstPass).toEqual([{ commissioner_notice: null }]);
    expect(migrated.secondPass).toEqual(migrated.firstPass);
    const rejectsMalformedNotice = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => {
      try {
        state.storage.sql.exec("UPDATE pool SET commissioner_notice = '   '");
        return false;
      } catch {
        return true;
      }
    });
    expect(rejectsMalformedNotice).toBe(true);
    expect((await send(slug, { type: "ReadPoolView", commandId: "read", actorId: "owner" })).body).toMatchObject({ pool: { commissionerNotice: null } });
  }, 90_000);

  it("authorizes, replays, replaces, and clears commissioner notices", async () => {
    const slug = `notice-authority-${crypto.randomUUID()}`;
    await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Notice authority", creatorId: "owner", creatorName: "Owner", password: "correct-password" });
    await send(slug, { type: "JoinPool", commandId: "join", actorId: "member", displayName: "Member", password: "correct-password" });

    const set = { type: "UpdatePoolSettings" as const, commandId: "set-notice", actorId: "owner", commissionerNotice: "Draft starts at noon." };
    const first = await send(slug, set);
    expect(first.body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, set)).body).toEqual(first.body);
    expect((await send(slug, { ...set, commissionerNotice: "Changed with the same key." })).body).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "member-notice", actorId: "member", commissionerNotice: "Forged" })).body).toEqual({ code: "FORBIDDEN" });
    for (const [commissionerNotice, commandId] of [["", "blank-notice"], ["   ", "whitespace-notice"], ["x".repeat(501), "overlong-notice"]] as const) {
      expect((await send(slug, { type: "UpdatePoolSettings", commandId, actorId: "owner", commissionerNotice })).body).toEqual({ code: "INVALID_COMMAND" });
    }
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "unknown-notice", actorId: "owner", commissionerNotice: "Notice", unexpected: true } as PoolCommand)).body).toEqual({ code: "INVALID_COMMAND" });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-set", actorId: "member" })).body).toMatchObject({ pool: { commissionerNotice: "Draft starts at noon." } });

    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "replace-notice", actorId: "owner", commissionerNotice: "Kickoff moved to one." })).body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-replaced", actorId: "member" })).body).toMatchObject({ pool: { commissionerNotice: "Kickoff moved to one." } });
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "clear-notice", actorId: "owner", commissionerNotice: null })).body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-cleared", actorId: "member" })).body).toMatchObject({ pool: { commissionerNotice: null } });
  }, 90_000);

  it("authorizes, replays, replaces, and clears commissioner rules without touching wagering state", async () => {
    const slug = `rules-authority-${crypto.randomUUID()}`;
    await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Rules authority", creatorId: "owner", creatorName: "Owner", password: "correct-password" });
    await send(slug, { type: "JoinPool", commandId: "join", actorId: "member", displayName: "Member", password: "correct-password" });
    const baseline = await send(slug, { type: "ReadPoolView", commandId: "baseline", actorId: "owner" });

    const set = { type: "UpdatePoolSettings" as const, commandId: "set-rules", actorId: "owner", commissionerRules: "Weekly picks are due by Sunday noon." };
    const first = await send(slug, set);
    // Rules-only updates are informational: the pool command version never moves.
    expect(first.body).toMatchObject({ commandVersion: (baseline.body as any).commandVersion });
    expect((await send(slug, set)).body).toEqual(first.body);
    expect((await send(slug, { ...set, commissionerRules: "Changed with the same key." })).body).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "member-rules", actorId: "member", commissionerRules: "Forged" })).body).toEqual({ code: "FORBIDDEN" });
    for (const [commissionerRules, commandId] of [["", "blank-rules"], ["   ", "whitespace-rules"], ["x".repeat(20001), "overlong-rules"]] as const) {
      expect((await send(slug, { type: "UpdatePoolSettings", commandId, actorId: "owner", commissionerRules })).body).toEqual({ code: "INVALID_COMMAND" });
    }
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "unknown-rules", actorId: "owner", commissionerRules: "Rules", unexpected: true } as PoolCommand)).body).toEqual({ code: "INVALID_COMMAND" });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-set", actorId: "member" })).body).toMatchObject({ pool: { commissionerRules: "Weekly picks are due by Sunday noon.", commissionerNotice: null } });

    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "replace-rules", actorId: "owner", commissionerRules: "Picks now lock at kickoff." })).body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-replaced", actorId: "member" })).body).toMatchObject({ pool: { commissionerRules: "Picks now lock at kickoff." } });
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "clear-rules", actorId: "owner", commissionerRules: null })).body).toMatchObject({ commandVersion: expect.any(String) });
    expect((await send(slug, { type: "ReadPoolView", commandId: "member-read-cleared", actorId: "member" })).body).toMatchObject({ pool: { commissionerRules: null } });
  }, 90_000);

  it("enforces membership, season, idempotency, and suspension authorization rules", async () => {
    const slug = `pool-${crypto.randomUUID()}`;
    const initialize: PoolCommand = { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Friday Pool", creatorId: "owner", creatorName: "Owner", password: "correct-password" };
    expect((await send(slug, initialize)).body).toMatchObject({ commandVersion: "1", status: "ready" });
    expect((await send(slug, initialize)).body).toMatchObject({ commandVersion: "1", status: "ready" });
    expect((await send(slug, { ...initialize, poolName: "Changed" })).body).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    await expect(send(slug, { type: "JoinPool", commandId: "join-bad", actorId: "member", displayName: "Member", password: "wrong-password" })).resolves.toMatchObject({ body: { code: "JOIN_DENIED" } });
    expect((await send(slug, { type: "JoinPool", commandId: "join", actorId: "member", displayName: "Member", password: "correct-password" })).body).toMatchObject({ commandVersion: "2" });
    expect((await send(slug, { type: "UpdatePoolSettings", commandId: "rotate", actorId: "owner", password: "new-password" })).body).toMatchObject({ commandVersion: "3" });
    expect((await send(slug, { type: "JoinPool", commandId: "old-password", actorId: "member-two", displayName: "Member Two", password: "correct-password" })).body).toMatchObject({ code: "JOIN_DENIED" });
    expect((await send(slug, { type: "JoinPool", commandId: "new-password", actorId: "member-two", displayName: "Member Two", password: "new-password" })).body).toMatchObject({ commandVersion: "4" });
    expect((await send(slug, { type: "CreateSeason", commandId: "draft", actorId: "owner", seasonId: "s1", label: "2026" })).body).toMatchObject({ commandVersion: "5" });
    const ownerView = (await send(slug, { type: "ReadPoolView", commandId: "read-owner", actorId: "owner" })).body;
    expect(ownerView.activeSeason).toBeNull();
    expect(ownerView.nextDraftSeason).toMatchObject({ id: "s1", state: "draft", rulesetVersion: "SHARE_POOL_2026_V1" });
    expect(ownerView.latestClosedSeason).toBeNull();
    expect(ownerView.currentMember).toMatchObject({ seasonBalances: [expect.objectContaining({ seasonId: "s1", availableMicros: "0", lockedMicros: "0" })] });
    expect(ownerView.members).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: "member", status: "active" })]));
    expect(ownerView.commissioner).toMatchObject({ seasonOrders: [expect.objectContaining({ seasonId: "s1" })] });
    expect((await send(slug, { type: "CreateSeason", commandId: "overlap", actorId: "owner", seasonId: "s2", label: "2027" })).body).toMatchObject({ code: "OVERLAPPING_SEASON" });
    expect((await send(slug, { type: "OpenSeason", commandId: "open", actorId: "owner", seasonId: "s1" })).body).toMatchObject({ commandVersion: "6" });
    expect((await send(slug, { type: "ReadPoolView", commandId: "read-active", actorId: "owner" })).body).toMatchObject({ activeSeason: { id: "s1", state: "active", rulesetVersion: "SHARE_POOL_2026_V1" } });
    expect((await send(slug, { type: "CloseSeason", commandId: "close", actorId: "owner", seasonId: "s1", reason: "completed" })).body).toMatchObject({ commandVersion: "7" });
    expect((await send(slug, { type: "OpenSeason", commandId: "reopen", actorId: "owner", seasonId: "s1" })).body).toMatchObject({ code: "SEASON_NOT_DRAFT" });

    expect((await send(slug, { type: "SuspendMember", commandId: "self-suspend", actorId: "owner", memberId: "owner" })).body).toMatchObject({ code: "CANNOT_SUSPEND_COMMISSIONER" });
    expect((await send(slug, { type: "SuspendMember", commandId: "suspend", actorId: "owner", memberId: "member" })).body).toMatchObject({ commandVersion: "8" });
    expect((await send(slug, { type: "ReadPoolView", commandId: "read-suspended", actorId: "member" })).body).toMatchObject({ code: "SUSPENDED" });
    expect((await send(slug, { type: "RestoreMember", commandId: "restore", actorId: "owner", memberId: "member" })).body).toMatchObject({ commandVersion: "9" });
    const memberView = (await send(slug, { type: "ReadPoolView", commandId: "read-member", actorId: "member" })).body;
    expect(memberView.latestClosedSeason).toMatchObject({ id: "s1", state: "closed", rulesetVersion: "SHARE_POOL_2026_V1" });
    expect((memberView.currentMember as { seasonBalances: unknown[] }).seasonBalances).toEqual(expect.arrayContaining([expect.objectContaining({ seasonId: "s1" })]));
    expect(memberView.members).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: "member", status: "active" })]));
    expect(memberView.commissioner).toBeNull();
    expect((await send(slug, { type: "UnknownCommand", commandId: "unknown", actorId: "owner", memberId: "member" } as unknown as PoolCommand)).body).toMatchObject({ code: "INVALID_COMMAND" });

    const stored = await runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => ({
      command: [...state.storage.sql.exec<{ request_json: string }>("SELECT request_json FROM processed_command WHERE id = 'init'")][0],
      pool: [...state.storage.sql.exec<{ password_hash: string }>("SELECT password_hash FROM pool")][0]
    }));
    expect(stored.command.request_json).not.toContain("correct-password");
    expect(stored.command.request_json).not.toContain("scrypt-v1");
    expect(stored.pool.password_hash).toMatch(/^scrypt-v1\$/);
  }, 90_000);
});
