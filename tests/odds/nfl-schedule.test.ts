import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import initial from "../../src/db/migrations/0001_initial.sql?raw";
import { weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { nflScheduleMigration } from "../fixtures/nfl-schedule-migration";
import { importReplayNflSchedule, prepareReviewedNflSchedule, readPublishedNflWeek } from "../../src/odds/nfl-schedule";
import { advanceReplayClock } from "../../src/platform/local-replay-clock";

const { DB: db } = env as { DB: D1Database };
const year = 2026;
const before = weeks[0].publishAt;
const move = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const first = weeks[0].games[1];
const overseas = weeks[7].games[2];
const schedule = () => ({
  seasonYear: year, phase: "regular", revision: 1,
  review: { reference: "Reviewed test calendar", reviewer: "calendar reviewer", reason: "Initial full slate" },
  weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
  games: weeks.flatMap(week => week.games.map(game => ({
    id: game.id, week: week.number, home: game.home, away: game.away, kickoff: game.kickoff as string | null,
    status: "scheduled", providerEventId: null as string | null
  })))
});
const revise = (input: ReturnType<typeof schedule>, revision: number, reason: string) => ({ ...input, revision, review: { ...input.review, reason } });
const update = (input: ReturnType<typeof schedule>, id: string, values: Partial<ReturnType<typeof schedule>["games"][number]>) => {
  Object.assign(input.games.find(game => game.id === id)!, values);
};
const read = (week: number, now = before) => readPublishedNflWeek(db, { seasonYear: year, week, now: new Date(now), source: "replay" });
const advance = async (now: string) => expect(await advanceReplayClock(db, now)).toBe(true);
const write = (input = schedule()) => importReplayNflSchedule(db, input);
const putEvent = (id: string, overrides: { home?: string; away?: string; kickoff?: string; league?: string; postseason?: number; omittedAt?: string } = {}) => db.prepare(`
  INSERT INTO sports_event (id,provider_event_id,league,home_team,away_team,starts_at,status,correction_version,last_polled_at,postseason,omitted_at)
  VALUES (?,?,?,?,?,?,'scheduled','0',?,?,?)`).bind(`sports-${id}`, id, overrides.league ?? "nfl", overrides.home ?? first.home, overrides.away ?? first.away,
    overrides.kickoff ?? first.kickoff, before, overrides.postseason ?? 0, overrides.omittedAt ?? null).run();

beforeEach(async () => {
  await applyD1Migrations(db, [{ name: "0001_initial.sql", queries: initial.split(";\n").filter(Boolean) }, nflScheduleMigration]);
  await db.exec("DELETE FROM nfl_schedule_game_revision; DELETE FROM nfl_schedule_revision; DELETE FROM sports_event; DELETE FROM odds_ingestion;");
});

it("publishes exact 18-week sets without any odds or provider IDs, including byes, overseas and holiday kickoffs and TBD dates", async () => {
  const input = schedule();
  const holiday = weeks[15].games[0];
  const holidayKickoff = "2026-12-25T18:00:00.000Z";
  update(input, holiday.id, { kickoff: holidayKickoff });
  update(input, weeks[17].games[0].id, { kickoff: null });
  await advance(before);
  await write(input);
  expect(await read(1, move(before, -1))).toBeNull();
  expect(await readPublishedNflWeek(db, { seasonYear: year, week: 1, now: new Date(before) })).toBeNull();
  for (const week of weeks) {
    const slate = await read(week.number);
    expect(slate).toMatchObject({ seasonYear: year, week: week.number, phase: "regular", revision: 1, publishedAt: before, source: "replay" });
    expect(slate?.games.map(game => game.id).sort()).toEqual(week.games.map(game => game.id).sort());
    expect(slate?.games.every(game => game.provider.state === "unmapped")).toBe(true);
  }
  expect((await read(5))?.games).toHaveLength(13);
  expect((await read(8))?.games).toContainEqual(expect.objectContaining({ id: overseas.id, kickoff: overseas.kickoff }));
  expect((await read(16))?.games).toContainEqual(expect.objectContaining({ id: holiday.id, kickoff: holidayKickoff }));
  expect((await read(18))?.games).toContainEqual(expect.objectContaining({ id: weeks[17].games[0].id, kickoff: null, lockAt: null }));
  expect(await db.prepare("SELECT COUNT(*) AS count FROM sports_event").first("count")).toBe(0);
  expect(await db.prepare("SELECT COUNT(*) AS count FROM market_offer").first("count")).toBe(0);
});

const testReviewedIds = (input = schedule()) => ({
  ...input,
  weeks: input.weeks.map(week => ({ ...week, gameIds: week.gameIds.map(id => id.replace("sim-2026-", "schedule-")) })),
  games: input.games.map(game => ({ ...game, id: game.id.replace("sim-2026-", "schedule-") }))
});

it("rejects missing games, duplicate IDs, invalid teams, nonregular phases and result-bearing imports", () => {
  const input = testReviewedIds();
  expect(() => prepareReviewedNflSchedule({ ...input, games: input.games.slice(1) })).toThrow(/272|missing/i);
  expect(() => prepareReviewedNflSchedule({ ...input, games: [...input.games.slice(1), input.games[1]] })).toThrow(/duplicate/i);
  expect(() => prepareReviewedNflSchedule({ ...input, weeks: input.weeks.map((week, i) => i ? week : { ...week, gameIds: [...week.gameIds.slice(1), input.weeks[1].gameIds[0]] }) })).toThrow(/set|duplicate|week/i);
  expect(() => prepareReviewedNflSchedule({ ...input, games: [{ ...input.games[0], home: "Boston Patriots" }, ...input.games.slice(1)] })).toThrow(/team|invalid enum/i);
  expect(() => prepareReviewedNflSchedule({ ...input, games: [{ ...input.games[0], home: first.home }, ...input.games.slice(1)] })).toThrow(/twice/i);
  for (const phase of ["preseason", "postseason"]) expect(() => prepareReviewedNflSchedule({ ...input, phase })).toThrow(/regular/i);
  expect(() => prepareReviewedNflSchedule({ ...input, games: [{ ...input.games[0], homeScore: 27 }, ...input.games.slice(1)] })).toThrow(/homeScore/i);
  expect(() => prepareReviewedNflSchedule({ ...input, source: "replay" })).toThrow(/source/i);
});

it("keeps stable identities and revision history through a flex and a locked postponement, without reopening", async () => {
  const original = schedule();
  await advance(before);
  await write(original);
  const flexAt = move(first.kickoff, -1);
  const flex = revise(schedule(), 2, "Reviewed flex before kickoff");
  const flexed = move(first.kickoff, 60 * 60 * 1000);
  update(flex, first.id, { kickoff: flexed });
  await advance(flexAt);
  await write(flex);
  expect((await read(1, flexAt))?.games).toContainEqual(expect.objectContaining({ id: first.id, kickoff: flexed, lockAt: flexed }));
  expect((await read(1, move(flexAt, -1)))?.games).toContainEqual(expect.objectContaining({ id: first.id, kickoff: first.kickoff, lockAt: first.kickoff }));
  expect(await readPublishedNflWeek(db, { seasonYear: year, week: 1, now: new Date(before), source: "replay", revision: 2 })).toBeNull();
  const postpone = revise(structuredClone(flex), 3, "Confirmed postponement after lock");
  update(postpone, first.id, { status: "postponed", kickoff: null });
  await advance(flexed); // equality is locked
  await write(postpone);
  expect((await read(1, flexed))?.games).toContainEqual(expect.objectContaining({ id: first.id, status: "postponed", kickoff: null, lockAt: flexed }));
  const resumed = revise(structuredClone(postpone), 4, "Confirmed reschedule in following week");
  const resumedAt = weeks[1].games[1].kickoff;
  update(resumed, first.id, { status: "scheduled", kickoff: resumedAt });
  await write(resumed);
  await write(original); // Old identical retry must not replace the active revision.
  expect(await read(1, flexed)).toMatchObject({ revision: 4, review: resumed.review });
  expect(await readPublishedNflWeek(db, { seasonYear: year, week: 1, now: new Date(flexed), source: "replay", revision: 3 })).toMatchObject({ revision: 3, review: postpone.review });
  expect((await read(1, flexed))?.games).toContainEqual(expect.objectContaining({ id: first.id, status: "scheduled", kickoff: resumedAt, lockAt: flexed }));
  expect((await read(2, flexed))?.games.some(game => game.id === first.id)).toBe(false);
  await expect(write(revise(original, 2, "Conflicting replay"))).rejects.toThrow(/revision/i);
  await expect(write(revise(original, 6, "Skipped revision"))).rejects.toThrow(/revision/i);
  const changed = revise(schedule(), 5, "Reversed identity");
  update(changed, first.id, { away: first.home, home: first.away });
  await expect(write(changed)).rejects.toThrow(/identity/i);
  expect((await read(1, flexed))?.revision).toBe(4);
});

it("requires verified event ID, exact orientation and kickoff, and never guesses between rematches", async () => {
  const original = schedule();
  const rematch = weeks[1].games.find(game => game.away === first.away)!;
  const sameWeek = weeks[1].games.find(game => game.home === first.home)!;
  update(original, rematch.id, { home: first.home });
  update(original, sameWeek.id, { home: rematch.home }); // preserve the exact weekly roster with a genuine rematch
  await advance(before);
  await write(original);
  const mapping = revise(structuredClone(original), 2, "Reviewed provider event ID");
  update(mapping, first.id, { providerEventId: "linked" });
  await expect(write(mapping)).rejects.toThrow(/mapping/i);
  await putEvent("linked", { home: first.away, away: first.home });
  await expect(write(mapping)).rejects.toThrow(/mapping/i);
  await db.exec("DELETE FROM sports_event;");
  await putEvent("linked", { kickoff: rematch.kickoff }); // same sides, wrong date
  await expect(write(mapping)).rejects.toThrow(/mapping/i);
  await db.exec("DELETE FROM sports_event;");
  await putEvent("linked", { postseason: 1 });
  await expect(write(mapping)).rejects.toThrow(/mapping/i);
  await db.exec("DELETE FROM sports_event;");
  await putEvent("linked");
  await putEvent("duplicate");
  await expect(write(mapping)).rejects.toThrow(/ambiguous.*mapping/i);
  await db.exec("DELETE FROM sports_event WHERE provider_event_id = 'duplicate';");
  await putEvent("rematch", { kickoff: rematch.kickoff });
  update(mapping, rematch.id, { providerEventId: "rematch" });
  await write(mapping);
  expect((await read(1))?.games).toContainEqual(expect.objectContaining({ id: first.id, providerEventId: "linked", provider: expect.objectContaining({ state: "observed", eventId: "sports-linked", correctionVersion: "0" }) }));
  expect((await read(2))?.games).toContainEqual(expect.objectContaining({ id: rematch.id, providerEventId: "rematch" }));
  await putEvent("replacement");
  const ambiguous = revise(structuredClone(mapping), 3, "Replacement provider ID");
  update(ambiguous, first.id, { providerEventId: "replacement" });
  await expect(write(ambiguous)).rejects.toThrow(/remap/i);
  await db.prepare("UPDATE sports_event SET omitted_at = ?, correction_version = '1' WHERE provider_event_id = 'linked'").bind(before).run();
  await expect(write(ambiguous)).rejects.toThrow(/terminal history/i);
  await db.exec("UPDATE sports_event SET correction_version = '0' WHERE provider_event_id = 'linked';");
  await write(ambiguous);
  const reuse = revise(structuredClone(ambiguous), 4, "Wrongly reuse an old provider ID");
  update(reuse, weeks[1].games[1].id, { providerEventId: "linked" });
  await expect(write(reuse)).rejects.toThrow(/claimed/i);
  expect((await read(1))?.revision).toBe(3);
});

it("retains cancelled and no-contest fixtures in the exact week set using reviewed status only", async () => {
  await advance(before);
  await write();
  const cancellation = revise(schedule(), 2, "Official pre-lock cancellation");
  update(cancellation, first.id, { status: "cancelled" });
  await write(cancellation);
  expect((await read(1))?.games.map(game => game.id).sort()).toEqual(weeks[0].games.map(game => game.id).sort());
  expect((await read(1))?.games).toContainEqual(expect.objectContaining({ id: first.id, status: "cancelled", provider: { state: "unmapped" } }));
  const other = weeks[0].games[2];
  await advance(other.kickoff);
  const noContest = revise(structuredClone(cancellation), 3, "Official no contest after lock");
  update(noContest, other.id, { status: "no_contest", kickoff: null });
  await write(noContest);
  expect((await read(1, other.kickoff))?.games).toContainEqual(expect.objectContaining({ id: other.id, status: "no_contest", lockAt: other.kickoff, provider: { state: "unmapped" } }));
});

it("reports provider corrections and omits future observations without treating missing or conflicting events as voids", async () => {
  await advance(before);
  await putEvent("linked");
  const input = schedule();
  update(input, first.id, { providerEventId: "linked" });
  await write(input);
  const after = move(first.kickoff, 3 * 60 * 60 * 1000);
  await db.prepare("UPDATE sports_event SET status='final', home_score='17', away_score='21', finalized_at=?, last_polled_at=?, correction_version='2' WHERE provider_event_id='linked'").bind(after, after).run();
  const game = async (now: string) => (await read(1, now))?.games.find(game => game.id === first.id);
  expect(await game(first.kickoff)).toMatchObject({ status: "scheduled", provider: { state: "missing" } });
  expect(await game(after)).toMatchObject({ status: "scheduled", provider: { state: "observed", status: "final", correctionVersion: "2", finalizedAt: after } });
  await db.prepare("UPDATE sports_event SET starts_at = ?").bind(after).run();
  expect(await game(after)).toMatchObject({ kickoff: first.kickoff, lockAt: first.kickoff, status: "scheduled", provider: { state: "conflict" } });
  await db.prepare("UPDATE sports_event SET starts_at = ?, home_team='Not the home team'").bind(first.kickoff).run();
  expect(await game(after)).toMatchObject({ status: "scheduled", provider: { state: "conflict" } });
});

it("requires replay clock startup before importing and refuses a first import at kickoff", async () => {
  await expect(write()).rejects.toThrow(/clock/i);
  await advance(first.kickoff);
  await expect(write()).rejects.toThrow(/kickoff/i);
  expect(await read(1, first.kickoff)).toBeNull();
});

it("uses the same atomic database publication rules for generated operator SQL without importing synthetic inputs", async () => {
  const reviewed = schedule();
  // The fixture's test-only namespace must not be accepted by the production preparer.
  expect(() => prepareReviewedNflSchedule(reviewed)).toThrow(/synthetic/i);
  // Even a syntactically valid reviewed artifact for a past season cannot publish now.
  const old = testReviewedIds({ ...reviewed, seasonYear: 2025,
    games: reviewed.games.map(game => ({ ...game, kickoff: game.kickoff!.replace(/^202[67]/, year => String(Number(year) - 1)) })) });
  const { sql, report } = prepareReviewedNflSchedule(old);
  expect(report.weeks.map(week => week.gameIds.length)).toEqual(weeks.map(week => week.games.length));
  await expect(db.prepare(sql).run()).rejects.toThrow(/kickoff/i);
  expect(await db.prepare("SELECT COUNT(*) AS count FROM nfl_schedule_revision").first("count")).toBe(0);

  const future = testReviewedIds({ ...reviewed, seasonYear: 2090,
    review: { ...reviewed.review, reason: "Operator's reviewed calendar" },
    games: reviewed.games.map(game => ({ ...game, kickoff: game.kickoff!.replace(/^202([67])/, (_, digit) => digit === "6" ? "2090" : "2091") })) });
  const command = prepareReviewedNflSchedule(future).sql;
  expect((await db.prepare(command).run()).meta.changes).toBeGreaterThan(0);
  expect((await db.prepare(command).run()).meta.changes).toBe(0);
  const published = await readPublishedNflWeek(db, { seasonYear: 2090, week: 1, now: new Date() });
  expect(published).toMatchObject({ source: "reviewed", revision: 1, review: future.review });
  expect(published?.games.map(game => game.id).sort()).toEqual(future.weeks[0].gameIds.sort());
});

it("maps seconds-only provider timestamps as the same instant for ambiguity checks and terminal evidence", async () => {
  await advance(before);
  await write();
  const mapping = revise(schedule(), 2, "Reviewed mapping of an existing provider event");
  update(mapping, first.id, { providerEventId: "linked" });
  await putEvent("linked", { kickoff: first.kickoff.replace(".000Z", "Z") });
  await putEvent("duplicate");
  await expect(write(mapping)).rejects.toThrow(/ambiguous.*mapping/i);
  await db.exec("DELETE FROM sports_event WHERE provider_event_id = 'duplicate';");
  await putEvent("other-spelling", { kickoff: first.kickoff.replace(".000Z", "Z") });
  await expect(write(mapping)).rejects.toThrow(/ambiguous.*mapping/i);
  await db.exec("DELETE FROM sports_event WHERE provider_event_id = 'other-spelling';");
  expect(await write(mapping)).toEqual({ published: true });
  const after = move(first.kickoff, 3 * 60 * 60_000);
  await db.prepare("UPDATE sports_event SET status='final', home_score='17', away_score='21', finalized_at=?, last_polled_at=?, correction_version='1' WHERE provider_event_id='linked'").bind(after, after).run();
  expect((await read(1, after))?.games.find(game => game.id === first.id)).toMatchObject({ kickoff: first.kickoff, provider: { state: "observed", status: "final", correctionVersion: "1" } });
});
