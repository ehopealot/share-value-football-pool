import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import migration from "../../src/db/migrations/0001_initial.sql?raw";
import pollGeneration from "../../src/db/migrations/0002_odds_poll_generation.sql?raw";
import { poolFormatMigration } from "../fixtures/pool-format-migration";
import { nflScheduleMigration } from "../fixtures/nfl-schedule-migration";
import type { PublishedNflWeek } from "../../src/odds/nfl-schedule";
import worker from "../../src/index.local";
import { replaySnapshot } from "../../e2e/fixtures/nfl-season/feed";
import { weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { results } from "../../e2e/fixtures/nfl-season/results";
import { replayVariants } from "../../e2e/fixtures/nfl-season/variations";
import type { ReplayObservation } from "../../e2e/fixtures/nfl-season/feed";
import type { ReplayEvidence } from "../../src/worker/nfl-season-replay-contract";
import type { Env } from "../../src/index";

const bindings = env as unknown as Env & { REPLAY_POOL_DO: DurableObjectNamespace };
const localEnv = { ...bindings, POOL_DO: bindings.REPLAY_POOL_DO, BETTER_AUTH_SECRET: "local-replay-test-only-auth-secret", NFL_SEASON_REPLAY: "1" };
type WorkerRequest = Parameters<NonNullable<typeof worker.fetch>>[0];
const db = bindings.DB;
const base = "http://127.0.0.1:8750";
const call = (path: string, data?: unknown, headers: Record<string, string> = {}, hostname = base) => worker.fetch!(
  new Request(`${hostname}${path}`, { headers: { origin: hostname, "content-type": "application/json", ...headers }, ...(data !== undefined && { method: "POST", body: JSON.stringify(data) }) }) as WorkerRequest,
  localEnv, {} as ExecutionContext
);
const replay = (suffix: string, data?: unknown) => call(`/__local-test/nfl-replay/${suffix}`, data);
const advance = async (currentTime: string) => expect(await (await replay("time", { currentTime })).json()).toEqual({ currentTime });
const publish = async (currentTime: string, observations?: readonly ReplayObservation[]) => {
  await advance(currentTime);
  const response = await replay("feed", { asOf: currentTime, events: replaySnapshot(currentTime, observations) });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ operationalOutcome: "published" });
};

beforeEach(async () => {
  await applyD1Migrations(db, [...[migration, pollGeneration].map((sql, index) => ({ name: `replay-${index}`, queries: sql.split(";\n").filter(Boolean) })), poolFormatMigration, nflScheduleMigration]);
  await db.exec("DELETE FROM pool_registry_command_response; DELETE FROM pool_registry; DELETE FROM nfl_schedule_game_revision; DELETE FROM nfl_schedule_revision; DELETE FROM odds_ingestion; DELETE FROM odds_league_poll; DELETE FROM market_offer; DELETE FROM sports_event;");
});

it("opts in at startup, rejects unsafe or partial snapshots, and ingests exact as-of sports facts", async () => {
  const week = weeks[0];
  const opener = week.games[1];
  const openerFinal = results.find(r => r.gameId === opener.id)!;
  expect((await call("/__local-test/seed", {})).status).toBe(404);
  expect((await call("/__local-test/result", {})).status).toBe(404);
  expect((await call("/__local-test/alarm", {})).status).toBe(404);
  expect((await call("/__local-test/nfl-replay/evidence", undefined, {}, "http://not-loopback.test")).status).toBe(404);
  expect(await (await replay("evidence")).json()).toMatchObject({ events: [], offers: [], lastSuccessAt: null });
  const off = await worker.fetch!(new Request(`${base}/__local-test/nfl-replay/evidence`) as WorkerRequest, { ...localEnv, NFL_SEASON_REPLAY: undefined }, {} as ExecutionContext);
  expect(off.status).toBe(404);
  await advance(week.publishAt);
  const events = replaySnapshot(week.publishAt);
  expect((await replay("feed", { asOf: opener.kickoff, events })).status).toBe(409);
  const invalid = [events.slice(1), [...events.slice(1), events[1]], [{ ...events[0], homeScore: 27 }, ...events.slice(1)], [{ ...events[0], id: "local-nfl-upcoming" }, ...events.slice(1)]];
  for (const bad of invalid) expect((await replay("feed", { asOf: week.publishAt, events: bad })).status).toBe(400);
  await publish(week.publishAt);
  expect((await replay("time", { currentTime: new Date(Date.parse(week.publishAt) - 1).toISOString() })).status).toBe(409);
  await publish(opener.kickoff);
  expect(await (await replay("evidence")).json()).toMatchObject({ currentTime: opener.kickoff, lastSuccessAt: opener.kickoff, events: expect.arrayContaining([
    { eventId: opener.id, startsAt: opener.kickoff, homeTeam: opener.home, awayTeam: opener.away, status: "in_progress", homeScore: null, awayScore: null, finalizedAt: null, correctionVersion: "0", omittedAt: null }
  ]) });
  await publish(openerFinal.at);
  await publish(weeks[1].publishAt);
  const evidence = await (await replay("evidence")).json() as ReplayEvidence;
  expect(evidence.events).toHaveLength(32);
  expect(evidence.offers).toHaveLength(32);
  expect(evidence.events).toContainEqual({ eventId: opener.id, startsAt: opener.kickoff, homeTeam: opener.home, awayTeam: opener.away, status: "final", homeScore: 17, awayScore: 21, finalizedAt: openerFinal.at, correctionVersion: "1", omittedAt: null });
  expect(evidence.offers).toContainEqual({ eventId: opener.id, market: "spread", canonicalBook: "DraftKings", retrievedAt: weeks[1].publishAt, offerVersion: `${opener.id}:spread:${weeks[1].publishAt}`, policyVersion: "CANONICAL_BOOKS_2026_V1", outcomes: [{ name: opener.home, price: -110, point: -2.5 }, { name: opener.away, price: -110, point: 2.5 }] });
});

it("publishes the fixture calendar separately from provider snapshots and only links observed weeks", async () => {
  const firstWeek = weeks[0];
  await advance(firstWeek.publishAt);
  const calendar = async (week: number) => await (await replay(`schedule/${week}`)).json() as PublishedNflWeek;
  expect((await replay("schedule/18")).status).toBe(404);
  expect((await replay("schedule", { phase: "regular", games: [] })).status).toBe(400);
  expect((await replay("schedule", {})).status).toBe(200);
  expect(await calendar(18)).toMatchObject({ week: 18, revision: 1, publishedAt: firstWeek.publishAt });
  expect((await calendar(18)).games.map(game => game.id).sort()).toEqual(weeks[17].games.map(game => game.id).sort());
  expect((await calendar(18)).games.every(game => game.status === "scheduled" && game.provider.state === "unmapped")).toBe(true);
  expect(await (await replay("evidence")).json()).toMatchObject({ events: [], offers: [] });
  expect((await replay("schedule", { throughWeek: 1 })).status).toBe(409);
  await publish(firstWeek.publishAt);
  expect((await calendar(1)).games.every(game => game.provider.state === "unmapped")).toBe(true);
  expect(await (await replay("schedule", { throughWeek: 1 })).json()).toEqual({ published: true });
  expect(await (await replay("schedule", { throughWeek: 1 })).json()).toEqual({ published: false });
  expect((await replay("schedule", { throughWeek: 2 })).status).toBe(409);
  expect((await calendar(1)).games.every(game => game.provider.state === "observed")).toBe(true);
  expect((await calendar(18)).games.every(game => game.provider.state === "unmapped")).toBe(true);
  for (const week of weeks.slice(1)) {
    await publish(week.publishAt);
    expect(await (await replay("schedule", { throughWeek: week.number })).json()).toEqual({ published: true });
    const slate = await calendar(week.number);
    expect(slate.revision).toBe(week.number + 1);
    expect(slate.games.map(game => game.providerEventId).sort()).toEqual(week.games.map(game => game.id).sort());
    expect(slate.games.every(game => game.provider.state === "observed" && game.provider.status === "scheduled")).toBe(true);
  }
  expect((await call("/__local-test/nfl-replay/schedule", {}, {}, "http://not-loopback.test")).status).toBe(404);
}, 30_000);

it("publishes only the fixed, unmapped rollover calendar on request without altering the original season", async () => {
  await advance(weeks[0].publishAt);
  const read = async (path: string) => await (await replay(path)).json() as PublishedNflWeek;
  expect((await replay("schedule", { seasonYear: 2028 })).status).toBe(400);
  expect((await replay("schedule", { seasonYear: 2027, throughWeek: 1 })).status).toBe(400);
  expect((await replay("schedule/1?seasonYear=2027")).status).toBe(404);
  expect(await (await replay("schedule", {})).json()).toEqual({ published: true });
  const original = await read("schedule/1");
  const nextInput = { seasonYear: 2027 };
  expect(await (await replay("schedule", nextInput)).json()).toEqual({ published: true });
  expect(await (await replay("schedule", nextInput)).json()).toEqual({ published: false });
  expect(await read("schedule/1")).toEqual(original);
  const next = await read("schedule/1?seasonYear=2027");
  expect(next).toMatchObject({ seasonYear: 2027, week: 1, revision: 1 });
  expect(next.games.map(({ id }) => id).sort()).toEqual(weeks[0].games.map(game => game.id.replace("2026", "2027")).sort());
  expect(next.games.every(game => game.kickoff?.startsWith("2027-") && game.providerEventId === null && game.provider.state === "unmapped")).toBe(true);
  expect(await read("schedule/18?seasonYear=2027")).toMatchObject({ seasonYear: 2027, week: 18 });
  expect(await (await replay("evidence")).json()).toMatchObject({ events: [], offers: [] });
});

it("can sign up and authenticate four distinct players on one loopback IP without bypassing sessions", async () => {
  const ids: string[] = [];
  const headers = { "cf-connecting-ip": "127.0.0.44" };
  for (const name of ["Ada", "Ben", "Cam", "Dee"]) {
    const credentials = { email: `${name.toLowerCase()}-roster@replay.test`, password: "test-roster-password" };
    const signup = await call("/api/auth/sign-up/email", { ...credentials, name }, headers);
    expect(signup.status, await signup.clone().text()).toBe(200);
    const login = await call("/api/auth/sign-in/email", credentials, headers);
    expect(login.status, await login.clone().text()).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const session = await (await call("/api/auth/get-session", undefined, { cookie })).json() as { user: { name: string; id: string } };
    expect(session.user.name).toBe(name);
    ids.push(session.user.id);
  }
  expect(new Set(ids).size).toBe(4);
  expect((await call("/api/auth/sign-in/email", { email: "ada-roster@replay.test", password: "test-roster-password" }, headers)).status).toBe(429);
  expect((await call("/api/pools", undefined, { "x-local-test-user": ids[0] })).status).toBe(401);
});

it("only drains actual registered alarms, refusing a missing required deadline without running pending work", async () => {
  const slug = "replay-negative";
  const at = weeks[0].publishAt;
  await advance(at);
  const signup = await call("/api/auth/sign-up/email", { name: "Replay Owner", email: `${slug}@example.test`, password: "test-owner-password" });
  expect(signup.ok, await signup.clone().text()).toBe(true);
  const login = await call("/api/auth/sign-in/email", { email: `${slug}@example.test`, password: "test-owner-password" });
  expect(login.ok, await login.clone().text()).toBe(true);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const created = await call("/api/pools", { slug, poolName: "Replay smoke", password: "test-pool-password", idempotencyKey: slug }, { cookie });
  expect(created.status, await created.clone().text()).toBe(201);
  const { poolId } = await created.json() as { poolId: string };
  const stub = localEnv.POOL_DO.get(localEnv.POOL_DO.idFromName(poolId));
  const atDeadline = new Date(Date.parse(at) + 3_600_000).toISOString(); // same test-only production grace as other DO tests
  const required = { poolSlug: slug, deadline: atDeadline };
  expect(await (await replay("alarms")).json()).toEqual({ currentTime: at, pending: [required] });
  expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  expect(await (await replay("alarms", {})).json()).toMatchObject({ ran: [], pending: [required] });
  await advance(atDeadline);
  // Simulate a broken scheduling registration, leaving committed outbox work intact.
  await runInDurableObject(stub, (_instance, state) => state.storage.kv.delete("nfl-replay-alarm"));
  const missing = await replay("alarms", { required });
  expect(missing.status).toBe(409);
  expect(await missing.json()).toMatchObject({ code: "NFL_REPLAY_REQUIRED_ALARM_MISSING", required, pending: [] });
  expect((await (await call("/api/pools", undefined, { cookie })).json() as { memberships: unknown[] }).memberships).toEqual([]);

  const another = await call("/api/pools", { slug: "replay-positive", poolName: "Real scheduled work", password: "test-pool-password", idempotencyKey: "positive" }, { cookie });
  expect(another.status).toBe(201);
  const next = { poolSlug: "replay-positive", deadline: new Date(Date.parse(atDeadline) + 3_600_000).toISOString() };
  await advance(next.deadline);
  const later = { poolSlug: "replay-later", deadline: new Date(Date.parse(next.deadline) + 3_600_000).toISOString() };
  const third = await call("/api/pools", { slug: later.poolSlug, poolName: "Second scheduled pool", password: "test-pool-password", idempotencyKey: "later" }, { cookie });
  expect(third.status).toBe(201);
  const early = await replay("alarms", { required: later });
  expect(early.status).toBe(409);
  expect(await early.json()).toMatchObject({ code: "NFL_REPLAY_REQUIRED_ALARM_NOT_DUE", required: later });
  await advance(later.deadline);
  expect(await (await replay("alarms", { required: later })).json()).toMatchObject({ ran: [next, later], pending: [] });
  expect(await (await replay("alarms", {})).json()).toMatchObject({ ran: [], pending: [] });
  const { memberships } = await (await call("/api/pools", undefined, { cookie })).json() as { memberships: Array<{ slug: string }> };
  expect(memberships.map(membership => membership.slug).sort()).toEqual([later.poolSlug, next.poolSlug]);

  await publish(later.deadline);
  const opener = weeks[0].games[1];
  const odds = async () => (await (await call(`/api/p/${next.poolSlug}/odds`, undefined, { cookie })).json() as { offers: Array<{ eventId: string }> }).offers;
  await advance(new Date(Date.parse(opener.kickoff) - 1).toISOString());
  expect(await odds()).toHaveLength(16);
  await advance(opener.kickoff);
  expect((await odds()).map(offer => offer.eventId)).not.toContain(opener.id);
  expect(await odds()).toHaveLength(15);
  const finalAt = results.find(result => result.gameId === opener.id)!.at;
  await publish(finalAt);
  expect(await (await call(`/api/p/${next.poolSlug}/scores`, undefined, { cookie })).json()).toEqual([{ eventId: opener.id, home: "17", away: "21" }]);

  // Real Share lifecycle discovery rearms itself when there is no Super Bowl in the fixture.
  const seasons = `/api/p/${next.poolSlug}/admin/seasons`;
  expect((await call(seasons, { seasonId: "s2026", label: "2026", idempotencyKey: "draft" }, { cookie })).status).toBe(200);
  expect((await call(`${seasons}/s2026/open`, { idempotencyKey: "open" }, { cookie })).status).toBe(200);
  const openAlarm = { poolSlug: next.poolSlug, deadline: new Date(Date.parse(finalAt) + 3_600_000).toISOString() };
  const discoveryRetry = { ...openAlarm, deadline: new Date(Date.parse(openAlarm.deadline) + 6 * 3_600_000).toISOString() };
  await advance(openAlarm.deadline);
  expect(await (await replay("alarms", { required: openAlarm })).json()).toMatchObject({ ran: [openAlarm], pending: [discoveryRetry] });

  await advance("2099-01-01T00:00:00.000Z");
  expect(await (await call("/api/auth/get-session", undefined, { cookie })).json()).toMatchObject({ user: { email: `${slug}@example.test` } });
  expect((await call("/api/pools", undefined, { "x-local-test-user": "injected-user" })).status).toBe(401);
}, 30_000);

it("allows Survivor creation only in loopback replay and leaves a draft on trusted contest time", async () => {
  const email = "replay-survivor-foundation@example.test";
  const password = "test-owner-password";
  const input = { slug: "replay-survivor", poolName: "Replay Survivor", password: "test-pool-password", idempotencyKey: "create-survivor", poolType: "survivor" };
  const ordinary = await worker.fetch!(new Request(`${base}/api/pools`, { method: "POST", headers: { origin: base, "content-type": "application/json", "x-local-test-user": "shortcut-user" }, body: JSON.stringify(input) }) as WorkerRequest, { ...localEnv, NFL_SEASON_REPLAY: undefined }, {} as ExecutionContext);
  expect(ordinary.status).toBe(403);
  expect(await ordinary.json()).toEqual({ code: "POOL_FORMAT_DISABLED" });
  expect((await call("/api/pools", input, { "x-local-test-user": "shortcut-user" })).status).toBe(401);
  const at = weeks[0].publishAt;
  await advance(at);
  expect((await call("/api/auth/sign-up/email", { name: "Survivor Owner", email, password })).ok).toBe(true);
  const login = await call("/api/auth/sign-in/email", { email, password });
  expect(login.ok).toBe(true);
  const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
  const created = await call("/api/pools", input, headers);
  expect(created.status, await created.clone().text()).toBe(201);
  expect(await created.json()).toMatchObject({ poolType: "survivor", status: "ready" });
  const poolPath = `/api/p/${input.slug}`;
  const draftPath = `${poolPath}/admin/seasons`;
  expect((await call(draftPath, { seasonId: "s2026", nflSeasonYear: 2026, label: "2026", idempotencyKey: "draft" }, headers)).status).toBe(200);
  expect(await (await call(`${poolPath}/survivor/view`, undefined, headers)).json()).toMatchObject({ activeSeason: null, nextDraftSeason: { id: "s2026", nflSeasonYear: 2026, rulesetVersion: "SURVIVOR_V1", createdAt: at } });
  expect(await (await call(`${draftPath}/s2026/open`, { idempotencyKey: "open" }, headers)).json()).toEqual({ code: "NFL_SCHEDULE_UNVERIFIED" });
  const deadline = new Date(Date.parse(at) + 3_600_000).toISOString();
  const required = { poolSlug: input.slug, deadline };
  await advance(deadline);
  expect(await (await replay("alarms", { required })).json()).toMatchObject({ ran: [required], pending: [] });
  expect(await (await call("/api/pools", undefined, headers)).json()).toEqual({ memberships: [expect.objectContaining({ slug: input.slug, poolType: "survivor" })] });
}, 30_000);

it("refuses to start on ordinary seeded storage rather than flooring provider observations to wall time", async () => {
  const seeded = await worker.fetch!(new Request(`${base}/__local-test/seed`, { method: "POST" }) as WorkerRequest, { ...localEnv, NFL_SEASON_REPLAY: undefined }, {} as ExecutionContext);
  expect(seeded.status).toBe(200);
  expect((await replay("time", { currentTime: weeks[0].publishAt })).status).toBe(409);
  expect((await replay("feed", { asOf: "2026-09-09T18:59:00.000Z", events: [] })).status).toBe(409);
});

it("accepts a complete season-sized snapshot with a Week 18 loss override, not a result delta", async () => {
  const [wipeout] = replayVariants.wipeout;
  await publish(wipeout.at, replayVariants.wipeout);
  const observed = await (await replay("evidence")).json() as ReplayEvidence;
  expect(observed.events).toHaveLength(272);
  expect(observed.offers).toHaveLength(272);
  expect(observed.events.every(event => event.status === "final" && event.omittedAt === null)).toBe(true);
  expect(observed.events).toContainEqual(expect.objectContaining({ eventId: wipeout.id, status: "final", homeScore: 20, awayScore: 27 }));
});

it("publishes a moved live line while retaining all unrelated games and unchanged results", async () => {
  const [movement] = replayVariants.movingLine;
  await publish(weeks[0].publishAt);
  await publish(movement.at, replayVariants.movingLine);
  const observed = await (await replay("evidence")).json() as ReplayEvidence;
  expect(observed.events).toHaveLength(16);
  expect(observed.events.every(event => event.status === "scheduled" && event.omittedAt === null && event.homeScore === null)).toBe(true);
  expect(observed.offers).toHaveLength(16);
  expect(observed.offers.find(offer => offer.eventId === movement.id)).toMatchObject({ canonicalBook: "DraftKings", retrievedAt: movement.at, outcomes: [{ point: -7.5 }, { point: 7.5 }] });
});

it("ingests a corrected score exactly once, preserving version and first final time on repeat polls", async () => {
  const [corrected] = replayVariants.correctedScore;
  const before = results.find(result => result.gameId === corrected.id)!;
  const evidence = async () => (await (await replay("evidence")).json() as ReplayEvidence).events.find(event => event.eventId === corrected.id);
  await publish(before.at);
  expect(await evidence()).toMatchObject({ homeScore: 24, awayScore: 21, correctionVersion: "1", finalizedAt: before.at });
  await publish(corrected.at, replayVariants.correctedScore);
  const changed = await evidence();
  expect(changed).toMatchObject({ homeScore: 25, awayScore: 21, correctionVersion: "2", finalizedAt: before.at });
  await publish(new Date(Date.parse(corrected.at) + 20 * 60_000).toISOString(), replayVariants.correctedScore);
  expect(await evidence()).toEqual(changed);
});
