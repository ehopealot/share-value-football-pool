import { applyD1Migrations, env } from "cloudflare:test";
import { expect } from "vitest";
import initial from "../../src/db/migrations/0001_initial.sql?raw";
import polling from "../../src/db/migrations/0002_odds_poll_generation.sql?raw";
import { poolFormatMigration } from "./pool-format-migration";
import { nflScheduleMigration } from "./nfl-schedule-migration";
import worker from "../../src/index.local";
import type { Env } from "../../src/index";
import { nflReplayPrefix, type ReplayAlarm } from "../../src/worker/nfl-season-replay-contract";
import { replaySnapshot, type ReplayObservation } from "../../e2e/fixtures/nfl-season/feed";
import { rolloverSeasonYear, weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { importReplayNflSchedule } from "../../src/odds/nfl-schedule";

const bindings = env as unknown as Env & { REPLAY_POOL_DO: DurableObjectNamespace; POOL_BACKUP_SERVICE_TOKEN: string; POOL_PROJECTION_SERVICE_TOKEN: string };
const local = { ...bindings, POOL_DO: bindings.REPLAY_POOL_DO, BETTER_AUTH_SECRET: "survivor-fixture-auth-secret-test-only", NFL_SEASON_REPLAY: "1" };
const origin = "http://127.0.0.1:8750";
const password = "survivor-fixture-password";
const invoke = (route: string, data?: unknown, cookie?: string, ip?: string) => worker.fetch!(new Request(origin + route, {
  headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(ip ? { "cf-connecting-ip": ip } : {}) },
  ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) })
}) as Parameters<NonNullable<typeof worker.fetch>>[0], local, {} as ExecutionContext);

export const shift = (at: string, milliseconds: number) => new Date(Date.parse(at) + milliseconds).toISOString();
type Game = (typeof weeks)[number]["games"][number];
export async function survivorFixture() {
  const cookies = new Map<string, string>();
  await applyD1Migrations(local.DB, [...[initial, polling].map((sql, index) => ({ name: `survivor-${index}`, queries: sql.split(";\n").filter(Boolean) })), poolFormatMigration, nflScheduleMigration]);
  await local.DB.exec("DELETE FROM backup_cursor; DELETE FROM pool_registry_command_response; DELETE FROM pool_registry; DELETE FROM nfl_schedule_game_revision; DELETE FROM nfl_schedule_revision; DELETE FROM odds_ingestion; DELETE FROM odds_league_poll; DELETE FROM market_offer; DELETE FROM sports_event;");
  const slug = "survivor-" + crypto.randomUUID().slice(0, 12);
  const root = `/api/p/${slug}`;
  const control = async (endpoint: string, data?: unknown) => {
    const response = await invoke(`${nflReplayPrefix}/${endpoint}`, data);
    const text = await response.text();
    expect(response.status, `${endpoint}: ${text}`).toBe(200);
    return JSON.parse(text);
  };
  const advance = (currentTime: string) => control("time", { currentTime });
  const publish = async (at: string, observations?: readonly ReplayObservation[]) => {
    await advance(at);
    expect(await control("feed", { asOf: at, events: replaySnapshot(at, observations) })).toMatchObject({ operationalOutcome: "published" });
  };
  const start = weeks[0].publishAt;
  await advance(start);
  await control("schedule", {});
  const login = async (name: string) => {
    const email = `${name}-${slug}@test.example`;
    const ip = `2001:db8::${crypto.randomUUID().slice(0, 4)}`;
    expect((await invoke("/api/auth/sign-up/email", { name, email, password }, undefined, ip)).status).toBe(200);
    const session = await invoke("/api/auth/sign-in/email", { email, password }, undefined, ip);
    expect(session.status).toBe(200);
    cookies.set(name, session.headers.get("set-cookie")!.split(";")[0]);
    return (await session.json() as { user: { id: string } }).user.id;
  };
  const ada = await login("ada");
  const created = await invoke("/api/pools", { slug, poolName: "Survivor fixture", password, poolType: "survivor", idempotencyKey: slug }, cookies.get("ada"));
  expect(created.status, await created.clone().text()).toBe(201);
  const { poolId } = await created.json() as { poolId: string };
  const stub = local.POOL_DO.get(local.POOL_DO.idFromName(poolId));
  const call = async (member: string, path: string, input?: unknown) => {
    const response = await invoke(root + path, input, cookies.get(member));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const join = async (member: string) => {
    const id = await login(member);
    expect(await call(member, "/join", { password, idempotencyKey: `join-${member}` })).toMatchObject({ status: 200 });
    return id;
  };
  const ben = await join("ben");
  const draft = (seasonId: string, nflSeasonYear: number) => call("ada", "/admin/seasons", { seasonId, nflSeasonYear, label: String(nflSeasonYear), idempotencyKey: `draft-${seasonId}` });
  expect(await draft("season", 2026)).toMatchObject({ status: 200 });
  const open = (season = "season") => call("ada", `/admin/seasons/${season}/open`, { idempotencyKey: `open-${season}` });
  const week = (number: number) => weeks[number - 1];
  const schedule = (throughWeek: number) => control("schedule", { throughWeek });
  const drain = (deadline?: string) => control("alarms", deadline === undefined ? {} : { required: { poolSlug: slug, deadline } });
  const alarms = async () => (await control("alarms")).pending as ReplayAlarm[];
  const pick = (member: string, game: Game, expectedRevision: number, key: string, teamId = game.home, weekNo = Number(game.id.split("-")[2])) => call(member, `/survivor/seasons/season/weeks/${weekNo}/pick`, { gameId: game.id, teamId, expectedRevision, idempotencyKey: key });
  const read = (member: string, weekNo: number, season = "season") => call(member, `/survivor/seasons/${season}/weeks/${weekNo}`);
  const admin = (input: unknown, who = "ada") => call(who, "/survivor/seasons/season/resolutions", input);
  return { infrastructure: { db: local.DB, pools: local.POOL_DO, bucket: local.BACKUPS!, serviceToken: bindings.POOL_BACKUP_SERVICE_TOKEN }, poolId, ada, ben, stub, call, open, week, pick, read, slug, advance, draft, publish, schedule, drain, alarms, join, admin,
    publishRolloverSchedule: () => control("schedule", { seasonYear: rolloverSeasonYear }),
    revise: (manifest: Parameters<typeof importReplayNflSchedule>[1]) => importReplayNflSchedule(local.DB, manifest),
    backup: () => stub.fetch("https://pool.internal/internal/audit-export", { headers: { "x-backup-service-token": bindings.POOL_BACKUP_SERVICE_TOKEN } }),
    projection: () => stub.fetch("https://pool.internal/internal/projection", { headers: { "x-projection-service-token": bindings.POOL_PROJECTION_SERVICE_TOKEN } }) };
}
