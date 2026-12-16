import { survivorFixture, shift } from "../fixtures/survivor-pool";
import { weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { ReadSurvivorWeek, SurvivorAuditExport } from "../../src/contracts/survivor";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { drainOutbox, enqueueOutbox, type PoolOutboxMessage } from "../../src/durable/outbox";
import { poolOutboxMessage } from "../../src/contracts/commands";

const pools = (env as unknown as { POOL_DO: DurableObjectNamespace }).POOL_DO;
const send = async (slug: string, command: any): Promise<Record<string, unknown>> => {
  const stub = pools.get(pools.idFromName(slug));
  const post = async (value: unknown) => (await stub.fetch("https://pool.test/command", { method: "POST", body: JSON.stringify(value) })).json() as Promise<Record<string, unknown>>;
  if (command.type !== "PlaceStraightWager" && command.type !== "PlaceTeaserWager" && command.type !== "PlaceParlayWager") return post(command);
  const quoteKey = `quote:${command.commandId}`;
  const view = await post({ type: "ReadPoolView", commandId: `version:${quoteKey}`, actorId: command.actorId });
  const normalize = (leg: any) => ({ ...leg, adjustedLine: leg.adjustedLine ?? leg.originalLine, homeTeam: leg.homeTeam ?? "Home", awayTeam: leg.awayTeam ?? "Away" });
  const projection = { quoteKey, ownerMemberId: command.actorId, commandVersion: String(view.commandVersion), fingerprint: `fixture:${quoteKey}`, wagerId: command.wagerId, actorId: command.actorId, seasonId: command.seasonId, riskMicros: command.riskMicros, acceptedOdds: command.acceptedOdds, rulesetVersion: command.rulesetVersion, ...(command.type === "PlaceStraightWager" ? { leg: normalize(command.leg) } : { ...(command.type === "PlaceTeaserWager" ? { teaserPoints: command.teaserPoints } : {}), legs: command.legs.map(normalize) }) };
  const quoteType = command.type === "PlaceStraightWager" ? "QuoteStraightWager" : command.type === "PlaceTeaserWager" ? "QuoteTeaserWager" : "QuoteParlayWager";
  const quote = await post({ type: quoteType, commandId: quoteKey, actorId: command.actorId, identity: { actorId: command.actorId, quoteKey, fingerprint: projection.fingerprint }, projection });
  if (quote.code) return quote;
  return post({ type: command.type, commandId: command.commandId, actorId: command.actorId, wagerId: command.wagerId, quoteKey, quotedCommandVersion: String(quote.commandVersion), seasonId: quote.seasonId, riskMicros: quote.riskMicros, acceptedOdds: quote.acceptedOdds, rulesetVersion: quote.rulesetVersion, ...(command.type === "PlaceStraightWager" ? { leg: quote.leg } : { ...(command.type === "PlaceTeaserWager" ? { teaserPoints: quote.teaserPoints } : {}), legs: quote.legs }) });
};
const stateFor = <T>(slug: string, callback: (state: DurableObjectState) => T) => runInDurableObject(pools.get(pools.idFromName(slug)), (_instance, state) => callback(state));
const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

async function poolWithHiddenTicket(slug = `privacy-${crypto.randomUUID()}`) {
  await send(slug, { type: "InitializePool", commandId: "init", poolId: slug, slug, poolName: "Privacy", creatorId: "owner", creatorName: "Owner", password: "correct-password" });
  await send(slug, { type: "JoinPool", commandId: "member", actorId: "member", displayName: "Member", password: "correct-password" });
  await send(slug, { type: "JoinPool", commandId: "viewer", actorId: "viewer", displayName: "Viewer", password: "correct-password" });
  await send(slug, { type: "CreateSeason", commandId: "draft", actorId: "owner", seasonId: "s1", label: "2026" });
  await send(slug, { type: "OpenSeason", commandId: "open", actorId: "owner", seasonId: "s1" });
  const quote = await send(slug, { type: "QuoteShareOrder", commandId: "quote", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000" });
  await send(slug, { type: "ExecuteShareOrder", commandId: "fund", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000", quote: { priceMicros: String(quote.priceMicros), commandVersion: String(quote.commandVersion) }, reason: "fund member" });
  expect(await send(slug, { type: "PlaceStraightWager", commandId: "place", actorId: "member", wagerId: "w1", seasonId: "s1", riskMicros: "1000000", acceptedOdds: 100, rulesetVersion: "SHARE_POOL_2026_V1", leg: { eventId: "private-event", league: "nfl", canonicalBook: "DraftKings", retrievedAt: new Date().toISOString(), policyVersion: "CANONICAL_BOOKS_2026_V1", offerVersion: "offer-v1", canonicalOfferProof: { offerId: "private-event:spread:home", eventId: "private-event", offerVersion: "offer-v1", canonicalBook: "DraftKings", market: "spread", selection: "home", odds: -110, line: -3.5 }, market: "spread", selection: "home", originalLine: -3.5, originalOdds: -110, eventStartsAt: future } })).toMatchObject({ wagerId: "w1" });
  return slug;
}

describe("PoolDO privacy and committed outbox", () => {
  it("redacts every unstarted selection for nonowners, including the commissioner", async () => {
    const slug = await poolWithHiddenTicket();
    const owner = await send(slug, { type: "ReadWagers", commandId: "owner-read", actorId: "member" });
    expect(JSON.stringify(owner)).toContain("private-event");
    for (const actorId of ["owner", "viewer"]) {
      const view = await send(slug, { type: "ReadWagers", commandId: `read-${actorId}-${crypto.randomUUID()}`, actorId });
      const text = JSON.stringify(view);
      expect(text).not.toMatch(/private-event|DraftKings|spread|home|-3\.5|legs|riskMicros/);
    }
    await stateFor(slug, (state) => state.storage.sql.exec("UPDATE wager_leg SET event_starts_at = '1970-01-01T00:00:00.000Z' WHERE event_id = 'private-event'"));
    expect(JSON.stringify(await send(slug, { type: "ReadWagers", commandId: "post-start", actorId: "viewer" }))).toContain("private-event");
    const replayedRead: any = { type: "ReadWagers", commandId: "suspended-read", actorId: "viewer" };
    expect(await send(slug, replayedRead)).toMatchObject({ commandVersion: expect.any(String) });
    await send(slug, { type: "SuspendMember", commandId: "suspend-viewer", actorId: "owner", memberId: "viewer" });
    expect(await send(slug, replayedRead)).toMatchObject({ code: "SUSPENDED" });
  }, 30_000);

  it("reveals only started teaser legs to nonowners", async () => {
    const slug = await poolWithHiddenTicket();
    // The authoritative privacy fixture executes one million shares above. This separate,
    // freshly quoted order funds this independent second wager without changing that execution.
    const quote = await send(slug, { type: "QuoteShareOrder", commandId: "teaser-funding-quote", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000" });
    await send(slug, { type: "ExecuteShareOrder", commandId: "teaser-funding", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000", quote: { priceMicros: String(quote.priceMicros), commandVersion: String(quote.commandVersion) }, reason: "fund teaser" });
    const startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const teaserLeg = (eventId: string, line: number) => ({ eventId, league: "nfl" as const, canonicalBook: "DraftKings", retrievedAt: new Date().toISOString(), policyVersion: "CANONICAL_BOOKS_2026_V1", offerVersion: "offer-v1", canonicalOfferProof: { offerId: `${eventId}:spread:home`, eventId, offerVersion: "offer-v1", canonicalBook: "DraftKings", market: "spread" as const, selection: "home" as const, odds: -110, line }, market: "spread" as const, selection: "home" as const, originalLine: line, originalOdds: -110, adjustedLine: line + 6, eventStartsAt: startsAt });
    await send(slug, { type: "PlaceTeaserWager", commandId: "mixed-teaser", actorId: "member", wagerId: "mixed", seasonId: "s1", riskMicros: "1000000", acceptedOdds: -110, teaserPoints: 6, rulesetVersion: "SHARE_POOL_2026_V1", legs: [teaserLeg("started-leg", -6), teaserLeg("future-leg", -3)] });
    await stateFor(slug, (state) => state.storage.sql.exec("UPDATE wager_leg SET event_starts_at = '1970-01-01T00:00:00.000Z' WHERE event_id = 'started-leg'"));
    const view = JSON.stringify(await send(slug, { type: "ReadWagers", commandId: "mixed-read", actorId: "viewer" }));
    expect(view).toContain("started-leg");
    expect(view).not.toContain("future-leg");
  }, 30_000);

  it("emits only command-discriminated repair identities", async () => {
    const slug = await poolWithHiddenTicket();
    const quote = await send(slug, { type: "QuoteShareOrder", commandId: "extra-quote", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000" });
    const executed = await send(slug, { type: "ExecuteShareOrder", commandId: "extra-fund", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000", quote: { priceMicros: String(quote.priceMicros), commandVersion: String(quote.commandVersion) }, reason: "extra funding" });
    await send(slug, { type: "ReverseShareOrder", commandId: "reverse-fund", actorId: "owner", orderId: String(executed.orderId), reason: "correction" });
    await send(slug, { type: "CloseSeason", commandId: "close-season", actorId: "owner", seasonId: "s1", reason: "commissioner closure" });
    const events = await stateFor(slug, (state) => [...state.storage.sql.exec<{ id: string; event_type: string; version: string; payload_json: string }>("SELECT id, event_type, version, payload_json FROM outbox")]);
    const parsed = events.map((event) => poolOutboxMessage.safeParse({ eventId: event.id, eventType: event.event_type, version: event.version, payload: JSON.parse(event.payload_json) }));
    expect(parsed.every((event) => event.success)).toBe(true);
    expect(parsed.some((event) => event.success && event.data.eventType === "CommandApplied" && event.data.payload.commandType === "ExecuteShareOrder" && event.data.payload.orderId === String(executed.orderId))).toBe(true);
    expect(parsed.some((event) => event.success && event.data.eventType === "CommandApplied" && event.data.payload.commandType === "ReverseShareOrder" && event.data.payload.orderId === String(executed.orderId) && event.data.payload.memberId === "member" && event.data.payload.seasonId === "s1")).toBe(true);
    expect(parsed.some((event) => event.success && event.data.eventType === "SeasonClosed" && event.data.payload.seasonId === "s1" && event.data.payload.closeReason === "commissioner_closed")).toBe(true);
    expect(poolOutboxMessage.safeParse({ eventId: "incomplete", eventType: "CommandApplied", version: "1", payload: { poolId: slug, actorId: "owner", commandId: "missing-order", commandType: "ReverseShareOrder", seasonId: "s1", memberId: "member" } }).success).toBe(false);
    expect(poolOutboxMessage.safeParse({ eventId: "unknown", eventType: "CommandApplied", version: "1", payload: { poolId: slug, actorId: "owner", commandId: "unknown", commandType: "UnexpectedCommand" } }).success).toBe(false);
  }, 30_000);

  it("parses and drains least-data parlay placement identities without ticket terms", async () => {
    const slug = await poolWithHiddenTicket();
    const quote = await send(slug, { type: "QuoteShareOrder", commandId: "parlay-funding-quote", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000" });
    await send(slug, { type: "ExecuteShareOrder", commandId: "parlay-funding", actorId: "owner", seasonId: "s1", memberId: "member", mode: "shares", amountMicros: "1000000", quote: { priceMicros: String(quote.priceMicros), commandVersion: String(quote.commandVersion) }, reason: "fund parlay" });
    const parlayLeg = (eventId: string) => ({ eventId, league: "nfl", canonicalBook: "DraftKings", retrievedAt: new Date().toISOString(), policyVersion: "CANONICAL_BOOKS_2026_V1", offerVersion: "v1", canonicalOfferProof: { offerId: `${eventId}:spread:home`, eventId, offerVersion: "v1", canonicalBook: "DraftKings", market: "spread", selection: "home", odds: -110, line: -3 }, market: "spread", selection: "home", originalLine: -3, adjustedLine: -3, originalOdds: -110, eventStartsAt: future, homeTeam: "Home", awayTeam: "Away" });
    expect(await send(slug, { type: "PlaceParlayWager", commandId: "private-parlay-place", actorId: "member", wagerId: "private-parlay", seasonId: "s1", riskMicros: "1000000", acceptedOdds: 300, rulesetVersion: "PARLAY_2026_V1", legs: [parlayLeg("private-parlay-one"), parlayLeg("private-parlay-two")] })).toMatchObject({ wagerId: "private-parlay" });
    const sent: PoolOutboxMessage[] = [];
    await stateFor(slug, async (state) => {
      const stored = [...state.storage.sql.exec<{ id: string; event_type: string; version: string; payload_json: string }>("SELECT id,event_type,version,payload_json FROM outbox WHERE payload_json LIKE '%private-parlay-place%'")][0]!;
      const parsed = poolOutboxMessage.parse({ eventId: stored.id, eventType: stored.event_type, version: stored.version, payload: JSON.parse(stored.payload_json) });
      expect(parsed).toMatchObject({ eventType: "CommandApplied", payload: { commandType: "PlaceParlayWager", poolId: slug, actorId: "member", commandId: "private-parlay-place", seasonId: "s1", memberId: "member", wagerId: "private-parlay" } });
      expect(Object.keys(parsed.payload).sort()).toEqual(["actorId", "commandId", "commandType", "memberId", "poolId", "seasonId", "wagerId"]);
      state.storage.sql.exec("UPDATE outbox SET next_attempt_at=? WHERE id=?", new Date(0).toISOString(), stored.id);
      await drainOutbox(state, { send: async (message: PoolOutboxMessage) => sent.push(message) } as unknown as Queue<PoolOutboxMessage>);
    });
    expect(sent).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ commandType: "PlaceParlayWager", wagerId: "private-parlay" }) }));
    expect(JSON.stringify(sent)).not.toMatch(/private-parlay-one|riskMicros|acceptedOdds|legs/);
  }, 90_000);

  it("keeps a committed event after Queue failure and delivers it once on recovery", async () => {
    const slug = await poolWithHiddenTicket();
    const sent: PoolOutboxMessage[] = [];
    let fail = true;
    const queue = { send: async (message: PoolOutboxMessage) => { if (fail) throw new Error("queue offline"); sent.push(message); } } as unknown as Queue<PoolOutboxMessage>;
    await stateFor(slug, async (state) => {
      await state.storage.transaction(async () => enqueueOutbox(state.storage.sql, { eventId: "recovery-event", eventType: "CommandApplied", version: "99", payload: { poolId: slug, actorId: "owner", commandId: "recovery", commandType: "JoinPool", memberId: "member" } }));
      await drainOutbox(state, queue);
      expect([...state.storage.sql.exec("SELECT delivered_at, attempts FROM outbox WHERE version = '99'")][0]).toEqual({ delivered_at: null, attempts: 1 });
      fail = false;
      state.storage.sql.exec("UPDATE outbox SET next_attempt_at = ? WHERE version = '99'", new Date(0).toISOString());
      await drainOutbox(state, queue);
      expect(sent).toHaveLength(1);
      expect([...state.storage.sql.exec("SELECT delivered_at, attempts FROM outbox WHERE version = '99'")][0]).toEqual({ delivered_at: expect.any(String), attempts: 2 });
    });
  }, 30_000);

  it("retains invalid and out-of-order producer rows while rejecting duplicate identities", async () => {
    const slug = await poolWithHiddenTicket();
    await stateFor(slug, async (state) => {
      state.storage.sql.exec("INSERT INTO outbox (id, event_type, version, payload_json, attempts, next_attempt_at, created_at) VALUES ('invalid', 'SettlementApplied', '10', '{}', 0, ?, ?)", new Date(0).toISOString(), new Date().toISOString());
      const later: PoolOutboxMessage = { eventId: "out-of-order-2", eventType: "CommandApplied", version: "2", payload: { poolId: slug, actorId: "owner", commandId: "later", commandType: "JoinPool", memberId: "member" } };
      const earlier: PoolOutboxMessage = { ...later, eventId: "out-of-order-1", version: "1", payload: { ...later.payload, commandId: "earlier" } };
      enqueueOutbox(state.storage.sql, later);
      enqueueOutbox(state.storage.sql, earlier);
      expect(() => enqueueOutbox(state.storage.sql, later)).toThrow();
      const sent: PoolOutboxMessage[] = [];
      const queue = { send: async (message: PoolOutboxMessage) => sent.push(message) } as unknown as Queue<PoolOutboxMessage>;
      await drainOutbox(state, queue);
      expect(sent).toEqual(expect.arrayContaining([expect.objectContaining({ eventId: "out-of-order-1", version: "1" }), expect.objectContaining({ eventId: "out-of-order-2", version: "2" })]));
      expect(sent).not.toContainEqual(expect.objectContaining({ eventId: "invalid" }));
      expect([...state.storage.sql.exec("SELECT delivered_at, attempts, last_error FROM outbox WHERE id = 'invalid'")][0]).toEqual({ delivered_at: null, attempts: 5, last_error: "INVALID_OUTBOX_EVENT" });
    });
  }, 30_000);
});

it("keeps Survivor picks off commissioner, archive, export, queue, and projection paths until the selected kickoff", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  const preSave = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(await f.pick("ben", a, 0, "withdrawn-private-key")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", b, 1, "effective-private-key")).toMatchObject({ status: 200 });
  const nearKickoff = shift(b.kickoff, -1);
  await f.advance(nearKickoff);
  await f.drain();
  const commissioner = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(commissioner).toMatchObject({ commandVersion: preSave.commandVersion, slate: { picks: [], withoutPick: [] }, viewer: { pick: null, usedTeamIds: [] } });
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).viewer.pick).toMatchObject({ memberId: f.ben, gameId: b.id, revision: 2 });
  for (const who of ["ada", "ben"]) {
    const exported = SurvivorAuditExport.parse((await f.call(who, "/survivor/seasons/season/export")).body);
    expect(exported.slates[0].picks).toEqual([]);
    expect(JSON.stringify(exported)).not.toMatch(/private-key|password_hash|pick_revision|usedTeamIds/);
    expect(await f.call(who, "/history/season")).toMatchObject({ body: { code: "WRONG_POOL_FORMAT" } });
    expect(await f.call(who, "/activity")).toMatchObject({ body: { code: "WRONG_POOL_FORMAT" } });
  }
  expect((await f.stub.fetch("https://pool.internal/internal/audit-export")).status).toBe(404);
  expect(JSON.stringify(await f.projection().then(response => response.json()))).not.toMatch(/sim-2026-|private-key/);
  await runInDurableObject(f.stub, (_instance, state) => {
    const queue = JSON.stringify(state.storage.sql.exec("SELECT payload_json FROM outbox").toArray());
    expect(queue).not.toMatch(/sim-2026-|private-key|teamId|pickRevision|SaveSurvivorPick/);
  });
  await f.advance(b.kickoff);
  // Reaching a deadline never extends acceptance, but reveal waits for the recorded kickoff.
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body).slate.picks).toEqual([]);
  expect(await f.pick("ben", a, 2, "late-private-key")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  await f.drain(b.kickoff);
  const expected = [{ memberId: f.ben, gameId: b.id, teamId: b.home, savedAt: f.week(1).publishAt, grade: null }];
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body).slate.picks).toEqual(expected);
  expect(SurvivorAuditExport.parse((await f.call("ada", "/survivor/seasons/season/export")).body).slates[0].picks).toEqual(expected);
  expect(await f.admin({ idempotencyKey: "resolution-private-key", resolution: { action: "record_result", gameId: b.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "Official no-contest evidence" } })).toMatchObject({ status: 200 });
  const publicAudit = SurvivorAuditExport.parse((await f.call("ben", "/survivor/seasons/season/export")).body);
  expect(publicAudit.holds[0]).toMatchObject({ actorId: f.ada, reason: "Official no-contest evidence", proposedResult: { source: "commissioner" } });
  expect(publicAudit.slates[0].picks).toEqual([{ ...expected[0], grade: "void" }]);
  expect(JSON.stringify(publicAudit)).not.toContain("resolution-private-key");
  expect(JSON.stringify((await f.read("ben", 1)).body)).not.toContain("resolution-private-key");
});

it.each(["schedule", "provider", "commissioner"])("never reveals a pick or freezes the roster from a %s cancellation after a retained lock", async source => {
  const f = await survivorFixture();
  const [next, first] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ben", first, 0, "postponed-private")).toMatchObject({ status: 200 });
  const postponedAt = shift(first.kickoff, -45 * 60_000);
  const cancelledAt = shift(first.kickoff, 45 * 60_000);
  const postponed = { id: first.id, at: postponedAt, status: "postponed" as const };
  await f.publish(postponedAt, [postponed]);
  await f.drain();
  // Let the real lock alarm sample the provider's scoreless in_progress row before anyone records a void.
  const clockOnly = { id: first.id, at: first.kickoff, status: "in_progress" as const };
  await f.publish(first.kickoff, [postponed, clockOnly]);
  await f.drain();
  const cam = await f.join("cam");
  const expectPrivateUntilRealStart = async () => {
    for (const who of ["ada", "ben", "cam"]) {
      const view = ReadSurvivorWeek.parse((await f.read(who, 1)).body);
      expect(view.rosterFrozenAt).toBeNull();
      expect(view.slate.picks).toEqual([]);
      expect(SurvivorAuditExport.parse((await f.call(who, "/survivor/seasons/season/export")).body).slates[0].picks).toEqual([]);
    }
  };
  await expectPrivateUntilRealStart();
  await f.publish(cancelledAt, [postponed, clockOnly, { id: first.id, at: cancelledAt, status: source === "provider" ? "cancelled" : "in_progress" }]);
  if (source === "schedule") expect(await f.revise({ seasonYear: 2026, phase: "regular", revision: 3,
    review: { reference: "Official bulletin", reviewer: "Fixture", reason: "Postponed game canceled" },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(game => ({ id: game.id, week: week.number, home: game.home, away: game.away,
      kickoff: game.kickoff, status: game.id === first.id ? "cancelled" : "scheduled", providerEventId: week.number === 1 ? game.id : null }))) })).toEqual({ published: true });
  if (source === "commissioner") expect(await f.admin({ idempotencyKey: "cancel-postponed", resolution: { action: "record_result", gameId: first.id, expectedResultId: null,
    result: { status: "cancelled", homeScore: null, awayScore: null }, reason: "Official bulletin canceled the unstarted game" } })).toMatchObject({ status: 200 });
  await f.drain();
  await expectPrivateUntilRealStart();
  const nextKickoff = f.week(1).games.map(game => game.kickoff).filter(kickoff => kickoff > first.kickoff).sort()[0];
  expect(await f.pick("cam", next, 0, "valid-entry-after-cancel")).toMatchObject({ status: 200 });
  await f.advance(nextKickoff);
  await f.drain();
  const after = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  expect(after.rosterFrozenAt).toBe(nextKickoff);
  expect(after.standings.map(entry => entry.memberId)).toContain(cam);
  expect(after.viewer.pick).toMatchObject({ grade: "void" });
  expect(after.slate.picks.map(pick => pick.memberId)).not.toContain(f.ben);
});

it.each(["membership mutation", "blocked restoration"] as const)("retains an opener's postponement observed during a %s", async path => {
  const f = await survivorFixture();
  const [, first] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ben", first, 0, "private-opener")).toMatchObject({ status: 200 });
  const revise = (revision: number, canceled: boolean) => f.revise({ seasonYear: 2026, phase: "regular", revision,
    review: { reference: "Official bulletin", reviewer: "Fixture", reason: canceled ? "Opener provisionally canceled" : "Opener restored" },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(game => ({ id: game.id, week: week.number, home: game.home, away: game.away,
      kickoff: game.kickoff, status: canceled && game.id === first.id ? "cancelled" : "scheduled", providerEventId: week.number === 1 ? game.id : null }))) });
  if (path === "blocked restoration") {
    expect(await revise(3, true)).toEqual({ published: true });
    await f.drain();
  }
  const postponed = { id: first.id, at: shift(first.kickoff, -45 * 60_000), status: "postponed" as const };
  await f.publish(postponed.at, [postponed]);
  if (path === "membership mutation") {
    await f.join("cam"); // This is the only DO observation of the postponement.
  } else {
    expect(await revise(4, false)).toEqual({ published: true });
    await f.drain();
    const view = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
    expect(view.slate.games.find(game => game.gameId === first.id)).toMatchObject({ result: { result: { status: "cancelled" } } });
  }
  await f.publish(first.kickoff); // Scoreless in_progress at the original kickoff.
  await f.join("dee"); // Roster check on this command must agree with the following alarm's reveal check.
  await f.drain();
  for (const who of ["ada", "ben", "dee"]) {
    expect(ReadSurvivorWeek.parse((await f.read(who, 1)).body)).toMatchObject({ rosterFrozenAt: null, slate: { picks: [] } });
    expect(SurvivorAuditExport.parse((await f.call(who, "/survivor/seasons/season/export")).body).slates[0].picks).toEqual([]);
  }
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).viewer.pick).toMatchObject({ gameId: first.id, revision: 1 });
});

it("publishes only frozen Survivor entries' picks while retaining excluded revisions in backup", async () => {
  const f = await survivorFixture();
  const [, first] = f.week(1).games;
  const cam = await f.join("cam");
  expect(await f.open()).toMatchObject({ status: 200 });
  for (const who of ["ben", "cam"]) expect(await f.pick(who, first, 0, `saved-${who}`)).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("cam", 1)).body)).toMatchObject({ slate: { picks: [] }, viewer: { pick: { memberId: cam, gameId: first.id } } });
  expect(await f.call("ada", `/admin/members/${cam}/suspend`, { idempotencyKey: "suspend-before-kickoff" })).toMatchObject({ status: 200 });
  await f.advance(first.kickoff);
  expect(await f.call("ada", `/admin/members/${f.ben}/suspend`, { idempotencyKey: "suspend-at-kickoff" })).toMatchObject({ status: 200 });
  await f.drain();
  expect(await f.call("ada", `/admin/members/${cam}/restore`, { idempotencyKey: "restore-excluded-member" })).toMatchObject({ status: 200 });
  for (const who of ["ada", "cam"]) {
    const view = ReadSurvivorWeek.parse((await f.read(who, 1)).body);
    expect(view.standings.map(entry => entry.memberId).sort()).toEqual([f.ada, f.ben].sort());
    expect(view.slate.picks.map(pick => pick.memberId)).toEqual([f.ben]);
    const audit = SurvivorAuditExport.parse((await f.call(who, "/survivor/seasons/season/export")).body);
    expect(audit.slates[0].picks.map(pick => pick.memberId)).toEqual([f.ben]);
  }
  const backup = await f.backup().then(response => response.json());
  expect(backup).toMatchObject({ tables: { survivor_pick_revision: expect.arrayContaining([expect.objectContaining({ member_id: cam, game_id: first.id })]) } });
});
