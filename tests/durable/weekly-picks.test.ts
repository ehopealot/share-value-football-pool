import { runInDurableObject } from "cloudflare:test";
import { backupPools, decodeBackupKey } from "../../src/worker/backup-cron";
import { migrateAdditivePoolStorage } from "../../src/durable/schema";
import { nflReplayPrefix } from "../../src/worker/nfl-season-replay-contract";
import { describe, expect, it } from "vitest";
import { shift, survivorFixture } from "../fixtures/survivor-pool";
import { ReadSurvivorWeek, ReadSurvivorSeason, SurvivorAuditExport } from "../../src/contracts/survivor";
import { checkWeek } from "../../e2e/fixtures/nfl-season/answers";
import { results } from "../../e2e/fixtures/nfl-season/results";
import { rolloverSeasonYear, rolloverWeeks, weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { replayVariants } from "../../e2e/fixtures/nfl-season/variations";

describe("weekly Survivor picks through Worker and PoolDO", () => {
  it("binds a reviewed replay slate and commits a revision under server identity", async () => {
    const f = await survivorFixture();
    expect((await f.open()).status).toBe(200);
    const [a, b] = f.week(1).games;
    expect(await f.pick("ben", a, 0, "same-key")).toMatchObject({ status: 200, body: { revision: 1, teamId: a.home } });
    expect(await f.pick("ben", a, 0, "same-key")).toEqual(await f.pick("ben", a, 0, "same-key"));
    expect(await f.pick("ben", b, 0, "same-key")).toMatchObject({ body: { code: "IDEMPOTENCY_CONFLICT" } });
    const saves = await Promise.all([f.pick("ben", a, 1, "edit-a"), f.pick("ben", b, 1, "edit-b")]);
    expect(saves.map(save => save.status).sort()).toEqual([200, 400]);
    expect(saves.find(save => save.status === 400)?.body).toEqual({ code: "SURVIVOR_REVISION_STALE" });
  });
});


const finalAt = (gameId: string) => results.find(result => result.gameId === gameId)!.at;
const settleAt = (week: number) => weeks[week - 1].games.map(game => finalAt(game.id)).sort().at(-1)!;
const resolvedWeek = async (f: Awaited<ReturnType<typeof survivorFixture>>, week: number) => {
  await f.publish(settleAt(week));
  await f.drain();
};

it("freezes the roster at the first kickoff despite delayed alarm dispatch and checks both games at commit", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  const cam = await f.join("cam");
  expect(await f.call("ada", `/admin/members/${cam}/suspend`, { idempotencyKey: "suspend-cam" })).toMatchObject({ status: 200 });
  expect(await f.open()).toMatchObject({ status: 200 });
  await f.drain();
  await f.advance(shift(b.kickoff, -1));
  // Clear periodic schedule refresh and independently verify that the next registration is the exact kickoff.
  await f.drain();
  expect(await f.alarms()).toEqual([{ poolSlug: f.slug, deadline: b.kickoff }]);
  expect(await f.pick("ben", b, 0, "b-pick")).toMatchObject({ status: 200 });
  expect(await f.pick("ada", a, 0, "a-pick")).toMatchObject({ status: 200 });
  await f.advance(b.kickoff);
  expect(await f.pick("ada", b, 1, "new-game-locked")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  expect(await f.pick("ben", a, 1, "old-game-locked")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  const late = await f.join("late");
  expect(await f.call("ada", `/admin/members/${cam}/restore`, { idempotencyKey: "restore-cam" })).toMatchObject({ status: 200 });
  await f.drain(b.kickoff);
  for (const actor of ["late", "cam"]) expect(await f.pick(actor, a, 0, `${actor}-late`)).toMatchObject({ body: { code: "SURVIVOR_NO_ENTRY" } });
  const view = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(view.rosterFrozenAt).toBe(b.kickoff);
  expect(view.standings.map(entry => entry.memberId).sort()).toEqual([f.ada, f.ben].sort());
  expect(view.standings.some(entry => entry.memberId === late)).toBe(false);
  expect(view.slate.picks).toEqual([expect.objectContaining({ memberId: f.ben, gameId: b.id })]);
  expect(await f.drain()).toMatchObject({ ran: [] });
});

it("drives the 18-week answer key with real due alarms, preserves archive, and starts next year clean", async () => {
  const f = await survivorFixture();
  const memberIds = { Ada: f.ada, Ben: f.ben, Cam: await f.join("cam"), Dee: await f.join("dee") };
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  await f.drain();
  const memberName = (id: string) => Object.entries(memberIds).find(([, memberId]) => memberId === id)?.[0];
  for (let number = 1; number <= 18; number++) {
    const week = f.week(number);
    if (number > 1) {
      await f.publish(week.publishAt);
      await f.schedule(number);
    }
    if (number === 2) {
      const repeated = week.games.find(game => game.home === "TEN")!;
      expect(await f.pick("ada", repeated, 0, "repeat", "TEN")).toMatchObject({ body: { code: "SURVIVOR_TEAM_ALREADY_USED" } });
      expect(await f.pick("ada", repeated, 0, "alias", "Tennessee Titans")).toMatchObject({ body: { code: "INVALID_REQUEST" } });
    }
    expect(await f.pick("ada", week.games[0], 0, `ada-${number}`)).toMatchObject({ status: 200 });
    expect(await f.pick("ben", week.games[number === 18 ? 1 : 0], 0, `ben-${number}`)).toMatchObject({ status: 200 });
    if (number === 1) expect(await f.pick("dee", week.games[1], 0, "dee-1")).toMatchObject({ status: 200 });
    if (number === 18) {
      await f.publish(finalAt(week.games[1].id));
      await f.drain();
      const before = ReadSurvivorWeek.parse((await f.read("ada", 18)).body);
      expect(before.state).toBe("active");
      expect(before.standings.find(entry => entry.memberId === f.ben)).toMatchObject({ status: "eliminated", eliminatedWeek: 18 });
      expect(before.standings.every(entry => entry.status !== "winner")).toBe(true);
    }
    await resolvedWeek(f, number);
    const view = ReadSurvivorWeek.parse((await f.read("ada", number)).body);
    const actual = { picks: view.slate.picks.map(pick => ({ member: memberName(pick.memberId)!, gameId: pick.gameId, team: pick.teamId, grade: pick.grade })),
      standings: await Promise.all(view.standings.map(async entry => {
        const member = memberName(entry.memberId)!;
        const own = ReadSurvivorWeek.parse((await f.read(member.toLowerCase(), number)).body);
        return { member, used: own.viewer.usedTeamIds, status: entry.status, eliminatedWeek: entry.eliminatedWeek, reason: entry.elimination };
      })) };
    checkWeek("survivor", number, actual);
    expect(view.slate.games).toHaveLength(week.games.length);
    expect(view.slate.settledAt).toBe(settleAt(number));
    if (number < 18) expect(view.currentWeek).toBe(number + 1);
  }
  const archive = ReadSurvivorSeason.parse((await f.call("ada", "/survivor/seasons/season")).body);
  expect(archive.state).toBe("closed");
  expect(archive.standings.find(entry => entry.memberId === f.ada)).toMatchObject({ status: "winner", rank: 1 });
  expect(await f.projection().then(r => r.json())).toMatchObject({ seasons: [{ seasonId: "season", state: "closed" }] });
  const next = rolloverWeeks[0];
  await f.advance(next.publishAt);
  expect(await f.publishRolloverSchedule()).toEqual({ published: true });
  expect(await f.draft("next", rolloverSeasonYear)).toMatchObject({ status: 200 });
  expect(await f.open("next")).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1, "next")).body)).toMatchObject({ state: "active", standings: [], viewer: { canSubmit: true, usedTeamIds: [], pick: null } });
  const nextKickoff = next.games[1].kickoff;
  await f.advance(shift(nextKickoff, -1));
  await f.drain();
  expect(await f.alarms()).toEqual([{ poolSlug: f.slug, deadline: nextKickoff }]);
  await f.advance(nextKickoff);
  await f.drain(nextKickoff);
  const fresh = ReadSurvivorWeek.parse((await f.read("ada", 1, "next")).body);
  expect(fresh.rosterFrozenAt).toBe(nextKickoff);
  expect(fresh.standings.map(row => row.memberId).sort()).toEqual(Object.values(memberIds).sort());
  expect(fresh.standings.every(row => row.status === "alive" && row.rank === null)).toBe(true);
  expect(fresh.slate.picks).toEqual([]);
  expect(await f.call("ada", "/survivor/seasons/season")).toMatchObject({ status: 200, body: { state: "closed", standings: archive.standings } });
  expect(await f.admin({ idempotencyKey: "old-edit", resolution: { action: "record_result", gameId: f.week(18).games[0].id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "A rolled-over season is immutable" } })).toMatchObject({ body: { code: "SURVIVOR_SEASON_IMMUTABLE" } });
}, 90_000);

function pickCalendarFields(game: (typeof weeks)[number]["games"][number]) {
  return { id: game.id, home: game.home, away: game.away, kickoff: game.kickoff, status: "scheduled" as const, providerEventId: null };
}

it.each(["survivorTie", "survivorVoid"] as const)("grades %s from verified terminal evidence with a seconds-only provider kickoff", async (variant) => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  const providerKickoff = { id: b.id, at: f.week(1).publishAt, commenceTime: b.kickoff.replace(".000Z", "Z") };
  await f.publish(f.week(1).publishAt, [providerKickoff]);
  await f.schedule(1);
  await f.open();
  await f.pick("ada", a, 0, "ada-a");
  await f.pick("ben", b, 0, "ben-b");
  await f.publish(settleAt(1), [providerKickoff, ...replayVariants[variant]]);
  await f.drain();
  const view = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  const voided = variant === "survivorVoid";
  expect(view.viewer.pick?.grade).toBe(voided ? "void" : "tie");
  expect(view.viewer.usedTeamIds).toEqual(voided ? [] : [b.home]);
  expect(view.standings.find(entry => entry.memberId === f.ben)).toMatchObject({ status: voided ? "alive" : "eliminated", elimination: voided ? null : "tie" });
  expect(view.currentWeek).toBe(voided ? 2 : 1);
});

it("creates no season on or after the first kickoff and rejects spoofed mutations", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  expect(await f.call("ben", "/admin/seasons/season/open", { idempotencyKey: "unauthorized" })).toMatchObject({ status: 403 });
  await f.advance(b.kickoff);
  expect(await f.open()).toMatchObject({ status: 400, body: { code: "SURVIVOR_WEEK_ONE_STARTED" } });
  expect(await f.call("ada", "/survivor/seasons/season/weeks/1/pick", { actorId: f.ben, gameId: a.id, teamId: a.home, expectedRevision: 0, idempotencyKey: "spoof" })).toMatchObject({ status: 400, body: { code: "INVALID_REQUEST" } });
  expect(await f.call("outsider", "/survivor/seasons/season")).toMatchObject({ status: 401 });
});

async function twoWinningWeekOne(f: Awaited<ReturnType<typeof survivorFixture>>) {
  const [a, , , d] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", a, 0, "first-ada")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", d, 0, "first-ben")).toMatchObject({ status: 200 });
  return a;
}

it("applies a correction before any downstream lock exactly once and does not reveal withdrawn picks", async () => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  await resolvedWeek(f, 1);
  expect(await f.pick("ada", f.week(2).games[0], 0, "unplayed-week-2")).toMatchObject({ status: 200 });
  const correctedAt = f.week(2).publishAt;
  await f.publish(correctedAt, [{ id: a.id, at: correctedAt, homeScore: 17, awayScore: 20 }]);
  await f.schedule(2);
  await f.drain();
  const view = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  expect(view).toMatchObject({ state: "closed", currentWeek: 1, holds: [] });
  expect(view.standings).toEqual([expect.objectContaining({ memberId: f.ben, status: "winner" }), expect.objectContaining({ memberId: f.ada, status: "eliminated", eliminatedWeek: 1 })]);
  expect(ReadSurvivorWeek.parse((await f.read("ben", 2)).body).slate).toMatchObject({ openedAt: null, picks: [] });
  const overdue = (await f.alarms())[0];
  await f.advance(overdue.deadline);
  await f.drain(overdue.deadline);
  const backup = await f.backup().then(response => response.json()) as { tables: { survivor_result: { game_id: string }[]; survivor_grade_history: { member_id: string; grade: string }[] } };
  expect(backup.tables.survivor_result.filter(result => result.game_id === a.id)).toHaveLength(2);
  expect(backup.tables.survivor_grade_history.filter(grade => grade.member_id === f.ada).map(grade => grade.grade)).toEqual(["win", "loss"]);
});

it("preserves locked revisions and requires an attributed review for downstream eligibility changes", async () => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  await resolvedWeek(f, 1);
  const [next] = f.week(2).games;
  await f.publish(f.week(2).publishAt);
  await f.schedule(2);
  expect(await f.pick("ada", next, 0, "locked-ada")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", next, 0, "locked-ben")).toMatchObject({ status: 200 });
  const correction = [{ id: a.id, at: next.kickoff, homeScore: 17, awayScore: 20 }];
  await f.publish(next.kickoff, correction);
  await f.drain();
  const held = ReadSurvivorWeek.parse((await f.read("ada", 2)).body);
  expect(held).toMatchObject({ state: "active", viewer: { canSubmit: false } });
  const [hold] = held.holds;
  expect(hold).toMatchObject({ kind: "correction_review", gameId: a.id, resolvedAt: null, priorResult: { result: { homeScore: 27 } }, proposedResult: { result: { homeScore: 17 } } });
  const request = { idempotencyKey: "apply", resolution: { action: "apply_correction", holdId: hold.id, reason: "League confirmed corrected final and reviewed locked Week 2 choices" } };
  expect(await f.admin(request, "ben")).toMatchObject({ status: 403 });
  const applied = await f.admin(request);
  expect(applied).toMatchObject({ status: 200 });
  expect(await f.admin(request)).toEqual(applied);
  const resolved = ReadSurvivorWeek.parse((await f.read("ada", 2)).body);
  expect(resolved.standings.find(entry => entry.memberId === f.ada)).toMatchObject({ eliminatedWeek: 1, elimination: "loss" });
  expect(resolved.viewer.pick).toMatchObject({ teamId: next.home, revision: 1, grade: "ineligible", editable: false });
  expect(resolved.holds[0]).toMatchObject({ disposition: "apply_correction", reason: request.resolution.reason, actorId: f.ada });
  expect(resolved.state).toBe("active");
  await f.publish(settleAt(2), correction);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ben", 2)).body)).toMatchObject({ state: "closed", standings: [expect.objectContaining({ memberId: f.ben, status: "winner" }), expect.objectContaining({ memberId: f.ada, status: "eliminated" })] });
});

it("waits for a postponed game past the next kickoff and requires audited resolution plus acknowledgment without reopening", async () => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  const nextOpener = f.week(2).games[1];
  const postponed = [{ id: a.id, at: shift(a.kickoff, -60 * 60_000), status: "postponed" as const }];
  await f.publish(settleAt(1), postponed);
  await f.drain();
  const blocked = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(blocked).toMatchObject({ state: "active", currentWeek: 1, slate: { settledAt: null }, viewer: { pick: { grade: null } } });
  expect(await f.pick("ada", f.week(1).games[0], 1, "cannot-reopen")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  await f.publish(f.week(2).publishAt, postponed);
  await f.schedule(2);
  await f.publish(nextOpener.kickoff, postponed);
  await f.drain();
  const held = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(held.slate.picks.map(pick => pick.memberId)).not.toContain(f.ada);
  const [hold] = held.holds;
  expect(hold).toMatchObject({ kind: "delayed_results", week: 2 });
  const acknowledge = { idempotencyKey: "ack-delay", resolution: { action: "acknowledge_delay", holdId: hold.id, reason: "Published notice about the later Week 2 options" } };
  expect(await f.admin(acknowledge)).toMatchObject({ body: { code: "SURVIVOR_RESULTS_UNRESOLVED" } });
  expect(await f.admin({ idempotencyKey: "official-void", resolution: { action: "record_result", gameId: a.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "League bulletin declared Week 1 game no contest" } })).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body)).toMatchObject({ currentWeek: 1, viewer: { pick: { grade: "void" }, usedTeamIds: [] } });
  expect(await f.admin(acknowledge)).toMatchObject({ status: 200 });
  const next = ReadSurvivorWeek.parse((await f.read("ada", 2)).body);
  expect(next).toMatchObject({ currentWeek: 2, slate: { openedAt: nextOpener.kickoff, missedAt: null, withoutPick: [] } });
  expect(await f.pick("ada", nextOpener, 0, "cannot-reopen-next")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  expect(await f.pick("ada", f.week(2).games[0], 0, "available-next")).toMatchObject({ status: 200 });
});

it("takes a pre-lock cancellation out of the slate and allows the owner to replace it after its original kickoff", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  await f.open();
  expect(await f.pick("ben", b, 0, "pre-cancelled")).toMatchObject({ status: 200 });
  await f.advance(shift(b.kickoff, -60_000));
  expect(await f.revise({ seasonYear: 2026, phase: "regular", revision: 2, review: { reference: "Reviewed change", reviewer: "Fixture", reason: "Game cancelled" },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(game => ({ ...pickCalendarFields(game), week: week.number, status: game.id === b.id ? "cancelled" : "scheduled" }))) })).toEqual({ published: true });
  await f.drain();
  await f.advance(b.kickoff);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body)).toMatchObject({ viewer: { pick: { needsReplacement: true, editable: true } }, slate: { picks: [] } });
  expect(await f.pick("ben", a, 1, "replace-confirmed-cancel")).toMatchObject({ status: 200, body: { revision: 2 } });
});

const lastKickoff = (week: number) => weeks[week - 1].games.map(game => game.kickoff).sort().at(-1)!;
const reviseCancellations = async (f: Awaited<ReturnType<typeof survivorFixture>>, revision: number, cancelled: readonly string[], reason: string,
  firstWeekMapped = false, kickoffs: Record<string, string> = {}) => {
  expect(await f.revise({ seasonYear: 2026, phase: "regular", revision, review: { reference: "Official bulletin", reviewer: "Fixture", reason },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(game => ({ ...pickCalendarFields(game), week: week.number,
      status: cancelled.includes(game.id) ? "cancelled" : "scheduled", kickoff: kickoffs[game.id] ?? game.kickoff, providerEventId: firstWeekMapped && week.number === 1 ? game.id : null }))) })).toEqual({ published: true });
};

it("requires an audited exception for a canceled last-game selection, without waiving genuine misses", async () => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const [last, , , earlier] = f.week(1).games;
  const lastReplacement = f.week(1).games.filter(game => game.id !== last.id).map(game => game.kickoff).sort().at(-1)!;
  expect(last.kickoff).toBe(lastKickoff(1));
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", earlier, 0, "earlier-valid")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", last, 0, "last-game-pick")).toMatchObject({ status: 200 });
  await f.advance(lastReplacement);
  await f.drain();
  const before = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  expect(before.slate.missedAt).toBeNull();
  expect(before.viewer.pick).toMatchObject({ gameId: last.id, needsReplacement: false });
  const cancelAt = shift(last.kickoff, -60_000);
  expect(cancelAt > lastReplacement).toBe(true);
  await f.advance(cancelAt);
  await reviseCancellations(f, 3, [last.id], "Final scheduled game canceled without a replacement window", true);
  await f.publish(cancelAt);
  await f.drain();
  const held = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  const hold = held.holds.find(hold => !hold.resolvedAt);
  expect(hold).toMatchObject({ kind: "no_eligible_games", week: 1 });
  expect(held).toMatchObject({ state: "active", slate: { missedAt: lastReplacement, withoutPick: [{ memberId: cam, grade: "miss" }] } });
  expect(held.standings.find(entry => entry.memberId === f.ben)).toMatchObject({ status: "alive" });
  expect(held.slate.picks.map(row => row.memberId)).not.toContain(f.ben);
  const reason = "No game was still open when the last game was canceled";
  expect(await f.admin({ idempotencyKey: "displacement-exception", resolution: { action: "waive_misses", holdId: hold!.id, reason } })).toMatchObject({ status: 200 });
  await resolvedWeek(f, 1);
  const after = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(after).toMatchObject({ state: "active", currentWeek: 2, holds: [expect.objectContaining({ disposition: "waive_misses", reason, actorId: f.ada })] });
  expect(after.slate.withoutPick).toEqual(expect.arrayContaining([{ memberId: cam, grade: "miss" }, { memberId: f.ben, grade: "excused" }]));
  expect(after.slate.missesWaived).toBe(false);
  expect(after.slate.picks.map(row => row.memberId)).toEqual([f.ada]);
});

it.each(["before", "after"] as const)("counts only verified replacement opportunities when a provider conflict is repaired %s lock", async timing => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const [last, , conflict, earlier] = f.week(1).games;
  const cutoff = f.week(1).games.filter(game => game.id !== last.id && game.id !== conflict.id).map(game => game.kickoff).sort().at(-1)!;
  const reviewedKickoff = shift(cutoff, 60 * 60_000);
  const cancellationAt = shift(cutoff, 30 * 60_000);
  const repairAt = shift(reviewedKickoff, (timing === "before" ? -15 : 45) * 60_000);
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", earlier, 0, "earlier-choice")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", last, 0, "last-choice")).toMatchObject({ status: 200 });
  const kickoffs = { [conflict.id]: reviewedKickoff };
  // The provider still has the old kickoff after the calendar flexes the game.
  await reviseCancellations(f, 3, [], "Reviewed kickoff conflicts with the current provider", true, kickoffs);
  await f.advance(cutoff);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).slate.games.find(game => game.gameId === conflict.id)).toMatchObject({ available: false });
  await f.advance(cancellationAt);
  await reviseCancellations(f, 4, [last.id], "Monday canceled while Sunday's later game was conflicted", true, kickoffs);
  if (timing === "before") {
    await f.publish(repairAt, [{ id: conflict.id, at: repairAt, commenceTime: reviewedKickoff, status: "scheduled" }]);
    expect(await f.pick("cam", conflict, 0, "verified-replacement")).toMatchObject({ status: 200 });
    // The newest provider row is now timestamped at lock. No alarm observed the repaired game before this poll.
    await f.publish(reviewedKickoff, [{ id: conflict.id, at: reviewedKickoff, commenceTime: reviewedKickoff, status: "in_progress" }]);
    await f.drain();
    const view = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
    expect(view).toMatchObject({ slate: { missedAt: reviewedKickoff, withoutPick: [{ memberId: f.ben, grade: "miss" }] }, holds: [] });
    expect(view.slate.picks).toContainEqual(expect.objectContaining({ memberId: cam, gameId: conflict.id }));
    return;
  }
  await f.publish(repairAt, [{ id: conflict.id, at: repairAt, commenceTime: reviewedKickoff, status: "in_progress" }]);
  await f.drain();
  const held = ReadSurvivorWeek.parse((await f.read("ben", 1)).body);
  expect(held).toMatchObject({ slate: { missedAt: cutoff, withoutPick: [{ memberId: cam, grade: "miss" }] },
    holds: [expect.objectContaining({ kind: "no_eligible_games", resolvedAt: null })] });
  expect(held.standings.find(entry => entry.memberId === f.ben)).toMatchObject({ status: "alive" });
  expect(await f.admin({ idempotencyKey: "waive-only-displaced", resolution: { action: "waive_misses", holdId: held.holds[0].id,
    reason: "There was no selectable replacement after the cancellation" } })).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).slate.withoutPick).toEqual(expect.arrayContaining([
    { memberId: cam, grade: "miss" }, { memberId: f.ben, grade: "excused" }
  ]));
});

it("uses the provider cancellation's effective time even if the first pool observation is a later repoll", async () => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const [last, , , earlier] = f.week(1).games;
  const cutoff = f.week(1).games.filter(game => game.id !== last.id).map(game => game.kickoff).sort().at(-1)!;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  for (const who of ["ada", "ben"]) expect(await f.pick(who, earlier, 0, `earlier-${who}`)).toMatchObject({ status: 200 });
  expect(await f.pick("cam", last, 0, "canceled-provider-pick")).toMatchObject({ status: 200 });
  const canceled = { id: last.id, at: shift(cutoff, -45 * 60_000), status: "cancelled" as const };
  const repoll = shift(cutoff, 45 * 60_000);
  await f.publish(canceled.at, [canceled]);
  await f.publish(repoll, [canceled]);
  await f.drain();
  const view = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(view).toMatchObject({ holds: [], slate: { missedAt: cutoff, withoutPick: [{ memberId: cam, grade: "miss" }] } });
  expect(view.slate.games.find(game => game.gameId === last.id)?.result).toMatchObject({ source: "provider", observedAt: repoll });
  const backup = await f.backup().then(response => response.json());
  expect(backup).toMatchObject({ tables: { survivor_result: expect.arrayContaining([expect.objectContaining({ game_id: last.id,
    observed_at: repoll, cancellation_effective_at: canceled.at })]) } });
});

it.each(["before", "after"] as const)("requires audited restoration of a settled game %s a downstream lock", async downstream => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const [last, , c, d] = f.week(1).games;
  const [next, early] = f.week(2).games;
  const priorFinal = f.week(1).games.filter(game => game.id !== last.id).map(game => finalAt(game.id)).sort().at(-1)!;
  const earlyKickoff = shift(priorFinal, 60 * 60_000);
  const kickoffs = downstream === "after" ? { [early.id]: earlyKickoff } : {};
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", c, 0, "early-ada")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", d, 0, "early-ben")).toMatchObject({ status: 200 });
  expect(await f.pick("cam", last, 0, "restore-cam-choice")).toMatchObject({ status: 200 });
  await f.advance(shift(f.week(1).games[1].kickoff, 1));
  await reviseCancellations(f, 3, [last.id], "Monday game canceled before Sunday replacements", true, kickoffs);
  await f.publish(priorFinal);
  await f.drain();
  const read = async (week: number) => ReadSurvivorWeek.parse((await f.read("ada", week)).body);
  expect(await read(1)).toMatchObject({ currentWeek: 2, slate: { settledAt: priorFinal, withoutPick: [{ memberId: cam, grade: "miss" }] } });
  expect(await f.pick("ada", next, 0, "downstream-saved", next.away)).toMatchObject({ status: 200 });
  if (downstream === "after") {
    await f.advance(earlyKickoff);
    await f.drain();
  }
  await reviseCancellations(f, 4, [], "Reviewed restoration before the canceled game's own original lock", true, kickoffs);
  expect(await f.pick("ben", next, 0, "published-restoration-before-alarm")).toMatchObject({ body: { code: "SURVIVOR_ON_HOLD" } });
  // Advance to a real pending alarm without crossing the restored game's original lock.
  await f.advance((await f.alarms())[0].deadline);
  await f.drain();
  const held = await read(1);
  const restoration = held.holds.find(hold => !hold.resolvedAt)!;
  expect(restoration).toMatchObject({ kind: "schedule_restoration", gameId: last.id, priorResult: { result: { status: "cancelled" } } });
  expect(held).toMatchObject({ currentWeek: 2, slate: { settledAt: priorFinal, withoutPick: [{ memberId: cam, grade: "miss" }] } });
  expect(await f.pick("ben", next, 0, "no-downstream-while-held")).toMatchObject({ body: { code: "SURVIVOR_ON_HOLD" } });
  const review = { idempotencyKey: "apply-restoration", resolution: { action: "apply_correction", holdId: restoration.id, reason: "Reviewed the restored game and downstream locks" } };
  expect(await f.admin(review, "ben")).toMatchObject({ status: 403 });
  if (downstream === "after") {
    expect(await f.admin(review)).toMatchObject({ body: { code: "SURVIVOR_RESTORATION_DOWNSTREAM_LOCKED" } });
    expect(await f.admin({ idempotencyKey: "keep-settlement", resolution: { ...review.resolution, action: "keep_result" } })).toMatchObject({ status: 200 });
    await f.drain();
    expect(await read(1)).toMatchObject({ currentWeek: 2, slate: { settledAt: priorFinal, withoutPick: [{ memberId: cam, grade: "miss" }] },
      holds: [expect.objectContaining({ disposition: "keep_result", actorId: f.ada })] });
  } else {
    expect(await f.admin(review)).toMatchObject({ status: 200 });
    expect(await read(1)).toMatchObject({ currentWeek: 1, slate: { settledAt: null, withoutPick: [] },
      holds: [expect.objectContaining({ disposition: "apply_correction", actorId: f.ada })] });
    expect((await read(1)).slate.games.find(game => game.gameId === last.id)).toMatchObject({ available: true, result: null });
    expect(await read(2)).toMatchObject({ slate: { openedAt: null }, viewer: { pick: { revision: 1, gameId: next.id, editable: false } } });
    expect(await f.pick("cam", next, 0, "eligibility-still-pending")).toMatchObject({ body: { code: "SURVIVOR_WEEK_NOT_OPEN" } });
    await resolvedWeek(f, 1);
    expect(await read(2)).toMatchObject({ currentWeek: 2, viewer: { pick: { revision: 1, gameId: next.id } } });
    expect((await read(2)).standings.find(entry => entry.memberId === cam)).toMatchObject({ status: "alive" });
  }
});

it("does not restore a second game after a retained pick locks in the withdrawn downstream week", async () => {
  const f = await survivorFixture();
  const [, , other, d, e] = f.week(1).games;
  const [last] = f.week(1).games;
  const [, downstream] = f.week(2).games;
  const priorFinal = f.week(1).games.filter(game => ![last.id, other.id].includes(game.id)).map(game => finalAt(game.id)).sort().at(-1)!;
  const laterLock = shift(priorFinal, 2 * 60 * 60_000);
  const kickoffs = { [other.id]: last.kickoff, [downstream.id]: laterLock };
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", d, 0, "first-ada")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", e, 0, "first-ben")).toMatchObject({ status: 200 });
  await reviseCancellations(f, 3, [last.id, other.id], "Two games canceled before the replacement deadline", true, kickoffs);
  await f.publish(priorFinal, [{ id: other.id, at: priorFinal, commenceTime: last.kickoff, status: "scheduled" }]);
  await f.drain();
  expect(await f.pick("ada", downstream, 0, "retain-after-rewind")).toMatchObject({ status: 200 });
  await reviseCancellations(f, 4, [], "Both games restored before their reviewed lock", true, kickoffs);
  await f.advance((await f.alarms())[0].deadline);
  await f.drain();
  const view = async (week: number) => ReadSurvivorWeek.parse((await f.read("ada", week)).body);
  const holds = (await view(1)).holds.filter(hold => hold.kind === "schedule_restoration" && !hold.resolvedAt);
  expect(holds.map(hold => hold.gameId).sort()).toEqual([last.id, other.id].sort());
  const review = (gameId: string, action = "apply_correction") => f.admin({ idempotencyKey: `${action}-${gameId}`,
    resolution: { action, holdId: holds.find(hold => hold.gameId === gameId)!.id, reason: "Reviewed the restoration and retained revisions" } });
  expect(await review(last.id)).toMatchObject({ status: 200 });
  expect(await view(2)).toMatchObject({ currentWeek: 1, slate: { openedAt: null }, viewer: { pick: { revision: 1, gameId: downstream.id } } });
  await f.advance(laterLock);
  expect(await review(other.id)).toMatchObject({ body: { code: "SURVIVOR_RESTORATION_DOWNSTREAM_LOCKED" } });
  expect(await review(other.id, "keep_result")).toMatchObject({ status: 200 });
  expect((await view(1)).slate.games.find(game => game.gameId === other.id)?.result).toMatchObject({ result: { status: "cancelled" } });
});

it.each(["normally", "after an archived postponement"] as const)("keeps a closed winner until a restoration is approved %s and the slate resolves", async mode => {
  const f = await survivorFixture();
  const [last, , c] = f.week(1).games;
  const priorFinal = f.week(1).games.filter(game => game.id !== last.id).map(game => finalAt(game.id)).sort().at(-1)!;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", c, 0, "archived-winner")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", last, 0, "archived-displaced")).toMatchObject({ status: 200 });
  await reviseCancellations(f, 3, [last.id], "Monday canceled before Sunday selections lock", true);
  await f.publish(priorFinal);
  await f.drain();
  const view = async () => ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  const closed = await view();
  expect(closed).toMatchObject({ state: "closed", standings: [expect.objectContaining({ memberId: f.ada, status: "winner" }), expect.objectContaining({ memberId: f.ben, elimination: "miss" })] });
  await reviseCancellations(f, 4, [], "Monday reinstated before its original lock", true);
  const archivedCheck = (await f.alarms())[0].deadline;
  if (mode === "after an archived postponement") await f.publish(archivedCheck, [{ id: last.id, at: archivedCheck, status: "postponed" }]);
  else await f.advance(archivedCheck);
  await f.drain(archivedCheck);
  const held = await view();
  expect(held).toMatchObject({ state: "closed", standings: closed.standings, holds: [expect.objectContaining({ kind: "schedule_restoration", resolvedAt: null })] });
  expect(held.slate.games.find(game => game.gameId === last.id)?.result).toMatchObject({ result: { status: "cancelled" } });
  if (mode === "after an archived postponement") {
    const clockOnlyAt = shift(last.kickoff, 45 * 60_000);
    await f.publish(clockOnlyAt, [{ id: last.id, at: clockOnlyAt, status: "in_progress" }]);
    expect(await view()).toEqual({ ...held, asOf: clockOnlyAt });
  }
  expect(await f.admin({ idempotencyKey: "approve-archive-restoration", resolution: { action: "apply_correction", holdId: held.holds[0].id,
    reason: "Reopen for the official restored game; no later locks occurred" } })).toMatchObject({ status: 200 });
  expect(await view()).toMatchObject({ state: "active", currentWeek: 1, slate: { settledAt: null },
    standings: expect.arrayContaining([expect.objectContaining({ memberId: f.ada, status: "alive" }), expect.objectContaining({ memberId: f.ben, status: "alive" })]) });
  if (mode === "after an archived postponement") {
    await f.drain();
    const reopened = await view();
    expect(reopened.slate.games.find(game => game.gameId === last.id)).toMatchObject({ status: "postponed", result: null });
    expect(reopened.slate.picks.map(pick => pick.memberId)).not.toContain(f.ben);
    const audit = SurvivorAuditExport.parse((await f.call("ada", "/survivor/seasons/season/export")).body);
    expect(audit.slates[0].picks.map(pick => pick.memberId)).not.toContain(f.ben);
    expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).viewer.pick).toMatchObject({ gameId: last.id, grade: null, revision: 1 });
  }
  await resolvedWeek(f, 1);
  expect(await view()).toMatchObject({ state: "active", currentWeek: 2, slate: { picks: expect.arrayContaining([expect.objectContaining({ memberId: f.ben, grade: "win" })]) } });
});

it("resumes a held week when a reviewed revision restores an unlocked game, keeping its cancellation evidence", async () => {
  const f = await survivorFixture();
  const [a] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ben", a, 0, "original")).toMatchObject({ status: 200 });
  const cancelled = f.week(1).games.map(game => game.id);
  await reviseCancellations(f, 2, cancelled, "Week 1 suspended pending league review");
  await f.drain();
  const held = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  const hold = held.holds.find(hold => hold.kind === "no_eligible_games")!;
  const evidence = held.slate.games.find(game => game.gameId === a.id)?.result;
  expect(evidence?.result.status).toBe("cancelled");
  await reviseCancellations(f, 3, cancelled.filter(id => id !== a.id), "League restored the final game before its lock");
  expect(await f.admin({ idempotencyKey: "resume-after-restoration", resolution: { action: "resume_week", holdId: hold.id, reason: "Reviewed future game is again playable" } })).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body).slate.games.find(game => game.gameId === a.id)).toMatchObject({ status: "scheduled", available: true, result: null });
  expect(await f.pick("ada", a, 0, "restored-game")).toMatchObject({ status: 200 });
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).viewer.pick).toMatchObject({ needsReplacement: false, editable: true });
  await f.advance(a.kickoff);
  await f.drain();
  const after = SurvivorAuditExport.parse((await f.call("ada", "/survivor/seasons/season/export")).body);
  expect(after.holds.filter(hold => !hold.resolvedAt)).toEqual([]);
  expect(after.slates[0].picks.map(pick => pick.memberId).sort()).toEqual([f.ada, f.ben].sort());
  expect(after.results).toContainEqual({ gameId: a.id, evidence });
});

it("uses the reviewed pre-lock restoration even when the first refresh runs at kickoff", async () => {
  const f = await survivorFixture();
  const [, first] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  await reviseCancellations(f, 2, [first.id], "Opener provisionally canceled");
  await f.drain();
  await f.advance(shift(first.kickoff, -1));
  await reviseCancellations(f, 3, [], "Opener restored before its existing lock");
  expect(await f.pick("ben", first, 0, "accept-reviewed-restoration")).toMatchObject({ status: 200 });
  await f.advance(first.kickoff);
  expect(await f.call("ada", `/admin/members/${f.ben}/suspend`, { idempotencyKey: "suspend-at-restored-kickoff" })).toMatchObject({ status: 200 });
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body)).toMatchObject({ rosterFrozenAt: first.kickoff,
    slate: { picks: [expect.objectContaining({ gameId: first.id, memberId: f.ben })] } });
});

it("shares first on a wipeout only after the entire slate, even with no remaining picks", async () => {
  const f = await survivorFixture();
  const [, b] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  await f.open();
  await f.pick("ada", b, 0, "loser-ada");
  await f.pick("ben", b, 0, "loser-ben");
  await f.publish(finalAt(b.id));
  await f.drain();
  const early = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(early.state).toBe("active");
  expect(early.standings.map(entry => entry.status)).toEqual(["eliminated", "eliminated"]);
  await resolvedWeek(f, 1);
  const final = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(final.state).toBe("closed");
  expect(final.standings.map(entry => [entry.status, entry.rank, entry.elimination])).toEqual([["winner", 1, "loss"], ["winner", 1, "loss"]]);
});

it("requires fresh replay storage for pre-release Survivor games without lock evidence", async () => {
  const f = await survivorFixture();
  await runInDurableObject(f.stub, (_instance, state) => {
    const { sql } = state.storage;
    sql.exec("ALTER TABLE survivor_game DROP COLUMN lock_eligible");
    expect(() => state.storage.transactionSync(() => migrateAdditivePoolStorage(sql))).not.toThrow();
  });
  expect(await f.open()).toMatchObject({ status: 200 });
  await runInDurableObject(f.stub, (_instance, state) => {
    const { sql } = state.storage;
    sql.exec("ALTER TABLE survivor_game DROP COLUMN lock_eligible");
    expect(() => state.storage.transactionSync(() => migrateAdditivePoolStorage(sql))).toThrow("SURVIVOR_REPLAY_STORAGE_RESET_REQUIRED");
  });
});

it("captures a full encrypted Survivor authority backup and replays the same command after isolated rehydration", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  await f.pick("ben", b, 0, "restore-first");
  const accepted = await f.pick("ben", a, 1, "restore-replay");
  const registered = (await f.alarms())[0];
  const key = btoa("Z".repeat(32));
  const { bucket, db, pools, serviceToken } = f.infrastructure;
  expect(await backupPools({ db, pools, bucket, encryptionKey: key, backupServiceToken: serviceToken })).toEqual({ attempted: 1, stored: 1 });
  const object = (await bucket.list()).objects.find(item => item.key.includes(f.poolId))!;
  const envelope = await (await bucket.get(object.key))!.json<{ nonce: string; ciphertext: string }>();
  expect(JSON.stringify(envelope)).not.toMatch(/restore-replay|sim-2026-|password_hash/);
  const bytes = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey("raw", decodeBackupKey(key), { name: "AES-GCM" }, false, ["decrypt"]);
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(envelope.nonce) }, cryptoKey, bytes(envelope.ciphertext));
  const backup = JSON.parse(new TextDecoder().decode(clear)) as { format: string; alarmAt: string; tables: Record<string, Record<string, SqlStorageValue>[]> };
  expect(backup.format).toBe("survivor-infrastructure-v1");
  expect(backup.alarmAt).toBe(registered.deadline);
  expect(backup.tables.survivor_pick_revision.map(revision => revision.game_id)).toEqual([b.id, a.id]);
  expect(backup.tables.pool[0].password_hash).toEqual(expect.any(String));
  expect(backup.tables.processed_command.some(replay => replay.id === "restore-replay")).toBe(true);
  expect(backup.tables.outbox.length).toBeGreaterThan(0);
  const isolated = pools.get(pools.newUniqueId());
  await runInDurableObject(isolated, (_instance, state) => {
    // Test-only restoration from the allowlisted backup into a fresh object. No product importer or PITR call.
    for (const [table, data] of Object.entries(backup.tables)) for (const row of data) {
      if (!/^[a-z_]+$/.test(table) || Object.keys(row).some(column => !/^[a-z_]+$/.test(column))) throw new Error("Unexpected fixture schema");
      state.storage.sql.exec(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
    }
    state.storage.kv.put("nfl-replay-alarm", Date.parse(backup.alarmAt));
  });
  const direct = (type: string, terms: object) => isolated.fetch("https://pool.internal/command", { method: "POST", body: JSON.stringify({ type, actorId: f.ben, seasonId: "season", week: 1, ...terms }) });
  expect(await direct("SaveSurvivorPick", { commandId: "restore-replay", gameId: a.id, teamId: a.home, expectedRevision: 1 }).then(response => response.json())).toEqual(accepted.body);
  expect(await direct("ReadSurvivorWeek", { commandId: "restore-read" }).then(response => response.json())).toEqual((await f.read("ben", 1)).body);
  expect(await isolated.fetch(`https://pool.internal${nflReplayPrefix}/alarm`).then(response => response.json())).toEqual({ deadline: registered.deadline });
});

it("does not eliminate entrants for a whole week that elapsed during a hold", async () => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  const postponed = [{ id: a.id, at: a.kickoff, status: "postponed" as const }];
  await f.publish(f.week(2).publishAt, postponed);
  await f.schedule(2);
  const at = settleAt(2);
  await f.publish(at, postponed);
  await f.drain();
  const previous = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  const delay = previous.holds.find(hold => hold.kind === "delayed_results")!;
  expect(delay.week).toBe(2);
  expect(await f.admin({ idempotencyKey: "record-void", resolution: { action: "record_result", gameId: a.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "Official no contest during overlapping schedule" } })).toMatchObject({ status: 200 });
  expect(await f.admin({ idempotencyKey: "ack", resolution: { action: "acknowledge_delay", holdId: delay.id, reason: "No remaining games in Week 2" } })).toMatchObject({ status: 200 });
  const held = ReadSurvivorWeek.parse((await f.read("ben", 2)).body);
  const noGames = held.holds.find(hold => hold.kind === "no_eligible_games")!;
  expect(held).toMatchObject({ currentWeek: 1, slate: { openedAt: null, withoutPick: [] } });
  expect(await f.admin({ idempotencyKey: "waive", resolution: { action: "waive_misses", holdId: noGames.id, reason: "No eligible pick window for Week 2 due to prior hold" } })).toMatchObject({ status: 200 });
  await f.drain();
  // Give the bounded current/next-slate sampler its next registered pass.
  const deadline = (await f.alarms())[0].deadline;
  await f.advance(deadline);
  await f.drain(deadline);
  const waived = ReadSurvivorWeek.parse((await f.read("ben", 2)).body);
  expect(waived).toMatchObject({ currentWeek: 3, slate: { missesWaived: true, missedAt: null, picks: [] } });
  expect(waived.slate.withoutPick.map(member => [member.memberId, member.grade]).sort()).toEqual([[f.ada, "excused"], [f.ben, "excused"]].sort());
  expect(waived.standings.map(entry => entry.status)).toEqual(["alive", "alive"]);
});

it.each(["repairs", "persists"] as const)("holds an unopened week when its only future game's provider conflict %s", async mode => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  const postponed = { id: a.id, at: a.kickoff, status: "postponed" as const };
  await f.publish(f.week(2).publishAt, [postponed]);
  await f.schedule(2);
  const [later] = f.week(2).games;
  const at = shift(later.kickoff, -60 * 60_000);
  const conflict = { id: later.id, at, commenceTime: shift(later.kickoff, 30 * 60_000) };
  await f.publish(at, [postponed, conflict]);
  await f.drain();
  const view = async () => ReadSurvivorWeek.parse((await f.read("ben", 2)).body);
  const delay = (await view()).holds.find(hold => hold.kind === "delayed_results")!;
  expect(await f.admin({ idempotencyKey: "void-overlap", resolution: { action: "record_result", gameId: a.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "Official no contest" } })).toMatchObject({ status: 200 });
  expect(await f.admin({ idempotencyKey: "ack-overlap", resolution: { action: "acknowledge_delay", holdId: delay.id, reason: "Review remaining eligibility" } })).toMatchObject({ status: 200 });
  const held = await view();
  expect(held).toMatchObject({ currentWeek: 1, slate: { openedAt: null, missedAt: null, withoutPick: [] } });
  expect(held.slate.games.find(game => game.gameId === later.id)).toMatchObject({ available: false });
  const noGames = held.holds.find(hold => hold.kind === "no_eligible_games" && !hold.resolvedAt)!;
  const resume = { idempotencyKey: "resume-conflict", resolution: { action: "resume_week", holdId: noGames.id, reason: "Confirm audited opening for usable choices" } };
  expect(await f.admin(resume)).toMatchObject({ body: { code: "SURVIVOR_NO_ELIGIBLE_GAMES" } });
  if (mode === "repairs") {
    await f.publish(shift(later.kickoff, -30 * 60_000), [postponed]);
    expect(await f.admin(resume)).toMatchObject({ status: 200 });
    expect((await view()).slate.games.find(game => game.gameId === later.id)).toMatchObject({ available: true });
    expect(await f.pick("ben", later, 0, "selection-after-repair")).toMatchObject({ status: 200 });
  } else {
    await f.publish(later.kickoff, [postponed, { ...conflict, status: "scheduled" }]);
    await f.drain();
    expect(await view()).toMatchObject({ currentWeek: 1, slate: { openedAt: null, missedAt: null, withoutPick: [] },
      holds: expect.arrayContaining([expect.objectContaining({ id: noGames.id, resolvedAt: null })]) });
  }
});

it("eliminates a missed entry at the last kickoff via a registered alarm, even with no submissions or scores", async () => {
  const f = await survivorFixture();
  const last = f.week(1).games[0].kickoff;
  expect(await f.open()).toMatchObject({ status: 200 });
  await f.advance(shift(last, -1));
  await f.drain();
  expect(await f.alarms()).toEqual([{ poolSlug: f.slug, deadline: last }]);
  const before = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(before.standings.map(entry => entry.status)).toEqual(["alive", "alive"]);
  await f.advance(last);
  await f.drain(last);
  const at = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(at.state).toBe("active");
  expect(at.standings.map(entry => [entry.status, entry.elimination, entry.eliminatedWeek])).toEqual([["eliminated", "miss", 1], ["eliminated", "miss", 1]]);
  expect(at.slate).toMatchObject({ missedAt: last, settledAt: null, picks: [] });
});

it("retains an already reached lock after a reviewed reschedule and reveals only at the revised start", async () => {
  const f = await survivorFixture();
  const a = await twoWinningWeekOne(f);
  const newKickoff = shift(a.kickoff, 24 * 60 * 60_000);
  const postponedAt = shift(a.kickoff, -30 * 60_000);
  const revisedAt = shift(a.kickoff, 60 * 60_000);
  const final = shift(newKickoff, 3 * 60 * 60_000);
  const weather = [
    { id: a.id, at: postponedAt, status: "postponed" as const },
    { id: a.id, at: revisedAt, status: "scheduled" as const, commenceTime: newKickoff },
    { id: a.id, at: final, status: "final" as const, commenceTime: newKickoff, homeScore: 27, awayScore: 20 }
  ];
  await f.publish(postponedAt, weather);
  await f.drain();
  await f.advance(shift(a.kickoff, -1));
  await f.drain();
  await f.advance(a.kickoff);
  await f.drain(a.kickoff);
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).slate.picks.some(pick => pick.memberId === f.ada)).toBe(false);
  await f.publish(revisedAt, weather);
  expect(await f.revise({ seasonYear: 2026, phase: "regular", revision: 3,
    review: { reference: "Official game bulletin", reviewer: "Fixture", reason: "Reviewed reschedule" },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(game => ({ ...pickCalendarFields(game), week: week.number, kickoff: game.id === a.id ? newKickoff : game.kickoff, providerEventId: week.number === 1 ? game.id : null }))) })).toEqual({ published: true });
  await f.drain();
  const moved = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(moved.slate.games.find(game => game.gameId === a.id)).toMatchObject({ kickoff: newKickoff, lockAt: a.kickoff, available: false, result: null });
  expect(moved.viewer.pick).toMatchObject({ editable: false, grade: null });
  expect(await f.pick("ada", a, 1, "no-rescheduled-replacement")).toMatchObject({ body: { code: "SURVIVOR_PICK_LOCKED" } });
  await f.advance(shift(newKickoff, -1));
  await f.drain();
  expect(await f.alarms()).toEqual([{ poolSlug: f.slug, deadline: newKickoff }]);
  await f.advance(newKickoff);
  await f.drain(newKickoff);
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).slate.picks).toContainEqual(expect.objectContaining({ memberId: f.ada, gameId: a.id }));
  await f.publish(final, weather);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body)).toMatchObject({ currentWeek: 2, viewer: { pick: { grade: "win" } } });
});

it("does not silently rewrite an archived winner when a new final arrives before rollover", async () => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  await f.open();
  await f.pick("ada", a, 0, "archive-win");
  await f.pick("ben", b, 0, "archive-loss");
  await resolvedWeek(f, 1);
  const closed = ReadSurvivorSeason.parse((await f.call("ben", "/survivor/seasons/season")).body);
  expect(closed).toMatchObject({ state: "closed", standings: [expect.objectContaining({ memberId: f.ada, status: "winner" }), expect.objectContaining({ memberId: f.ben, status: "eliminated" })] });
  const deadline = (await f.alarms())[0].deadline;
  await f.publish(deadline, [{ id: a.id, at: deadline, homeScore: 10, awayScore: 20 }]);
  await f.drain(deadline);
  const disputed = ReadSurvivorSeason.parse((await f.call("ben", "/survivor/seasons/season")).body);
  expect(disputed).toMatchObject({ state: "closed", standings: closed.standings, holds: [expect.objectContaining({ kind: "correction_review", resolvedAt: null, gameId: a.id })] });
  expect(await f.admin({ idempotencyKey: "keep-official", resolution: { action: "keep_result", holdId: disputed.holds[0].id, reason: "The league confirmed the prior official result; do not apply feed discrepancy" } })).toMatchObject({ status: 200 });
  expect(ReadSurvivorSeason.parse((await f.call("ben", "/survivor/seasons/season")).body)).toMatchObject({ state: "closed", standings: closed.standings,
    holds: [{ disposition: "keep_result", priorResult: { result: { homeScore: 27 } }, proposedResult: { result: { homeScore: 10 } } }] });
});

async function closeWeekOne(f: Awaited<ReturnType<typeof survivorFixture>>) {
  const [a, b] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  expect(await f.open()).toMatchObject({ status: 200 });
  expect(await f.pick("ada", a, 0, "ada-wins")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", b, 0, "ben-loses")).toMatchObject({ status: 200 });
  await resolvedWeek(f, 1);
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body).state).toBe("closed");
  return [a, b] as const;
}

it.each(["apply_correction", "keep_result"] as const)("regrades after the last of two closed-season holds when %s is resolved first", async firstAction => {
  const f = await survivorFixture();
  const [a, b] = await closeWeekOne(f);
  const at = (await f.alarms())[0].deadline;
  await f.publish(at, [{ id: a.id, at, homeScore: 13, awayScore: 17 }, { id: b.id, at, homeScore: 28, awayScore: 17 }]);
  await f.drain(at);
  const held = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(held.holds).toHaveLength(2);
  const ordered = [firstAction, firstAction === "apply_correction" ? "keep_result" : "apply_correction"] as const;
  for (const action of ordered) {
    const hold = held.holds.find(hold => hold.gameId === (action === "apply_correction" ? a.id : b.id))!;
    expect(await f.admin({ idempotencyKey: action, resolution: { action, holdId: hold.id, reason: "Reviewed both games against the league report" } })).toMatchObject({ status: 200 });
    if (action === firstAction) expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body).standings).toEqual(held.standings);
  }
  const reviewed = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(reviewed.state).toBe("closed");
  expect(reviewed.holds.every(hold => hold.resolvedAt)).toBe(true);
  expect(reviewed.standings).toEqual(expect.arrayContaining([f.ada, f.ben].map(memberId => expect.objectContaining({ memberId, status: "winner", rank: 1, elimination: "loss" }))));
  expect(reviewed.slate.picks.map(pick => pick.grade)).toEqual(["loss", "loss"]);
});

it("rejects opening a rollover draft when a correction has reopened the previous season", async () => {
  const f = await survivorFixture();
  const [, b] = await closeWeekOne(f);
  expect(await f.draft("rollover", rolloverSeasonYear)).toMatchObject({ status: 200 });
  const at = f.week(2).publishAt;
  await f.publish(at, [{ id: b.id, at, homeScore: 29, awayScore: 16 }]);
  await f.drain();
  const [hold] = ReadSurvivorWeek.parse((await f.read("ada", 1)).body).holds;
  expect(await f.admin({ idempotencyKey: "restore-ben", resolution: { action: "apply_correction", holdId: hold.id, reason: "Commissioner verified the correct winner" } })).toMatchObject({ status: 200 });
  await f.advance(rolloverWeeks[0].publishAt);
  await f.publishRolloverSchedule();
  expect(await f.open("rollover")).toMatchObject({ status: 400, body: { code: "OVERLAPPING_SEASON" } });
  expect(await f.call("ada", "/survivor/view")).toMatchObject({ body: { activeSeason: { id: "season" }, nextDraftSeason: { id: "rollover" } } });
});

it("excuses every historical absence of a reinstated member without excusing eligible misses", async () => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const dee = await f.join("dee");
  const a = await twoWinningWeekOne(f);
  const b = f.week(1).games[1];
  expect(await f.pick("cam", b, 0, "cam-1")).toMatchObject({ status: 200 });
  expect(await f.pick("dee", a, 0, "dee-1")).toMatchObject({ status: 200 });
  await resolvedWeek(f, 1);
  for (const number of [2, 3]) {
    await f.publish(f.week(number).publishAt);
    await f.schedule(number);
    for (const name of ["ada", "ben"]) expect(await f.pick(name, f.week(number).games[0], 0, `${name}-${number}`)).toMatchObject({ status: 200 });
    await resolvedWeek(f, number);
  }
  const at = f.week(4).publishAt;
  await f.publish(at, [{ id: b.id, at, homeScore: 35, awayScore: 17 }]);
  await f.schedule(4);
  await f.drain();
  const [hold] = ReadSurvivorWeek.parse((await f.read("ada", 3)).body).holds;
  expect(await f.admin({ idempotencyKey: "cam-reinstated", resolution: { action: "apply_correction", holdId: hold.id, reason: "League restored the Week 1 win" } })).toMatchObject({ status: 200 });
  const current = ReadSurvivorWeek.parse((await f.read("cam", 4)).body);
  expect(current.standings).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: cam, status: "alive" }), expect.objectContaining({ memberId: dee, status: "eliminated", elimination: "miss", eliminatedWeek: 2 })]));
  for (const number of [2, 3]) expect(ReadSurvivorWeek.parse((await f.read("ada", number)).body).slate.withoutPick).toContainEqual(expect.objectContaining({ memberId: cam, grade: "excused" }));
  expect(await f.pick("cam", f.week(4).games[0], 0, "cam-4")).toMatchObject({ status: 200 });
});

it.each(["after grading", "at the cutoff", "while the final game is postponed"] as const)("preserves a genuine miss when the first of successive corrections arrives %s", async timing => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  await twoWinningWeekOne(f);
  const game = f.week(1).games[4];
  expect(await f.pick("cam", game, 0, "cam-first")).toMatchObject({ status: 200 });
  await resolvedWeek(f, 1);
  const [last, , early] = f.week(2).games;
  const postponed = timing === "while the final game is postponed" ? [{ id: last.id, at: shift(early.kickoff, -45 * 60_000), status: "postponed" as const }] : [];
  const second = postponed.length ? early : last;
  await f.publish(f.week(2).publishAt);
  await f.schedule(2);
  for (const who of ["ada", "ben"]) expect(await f.pick(who, second, 0, `${who}-second`)).toMatchObject({ status: 200 });
  const view = async () => ReadSurvivorWeek.parse((await f.read("ada", 2)).body);
  if (timing === "after grading") {
    await resolvedWeek(f, 2);
    expect((await view()).slate.withoutPick).toEqual([{ memberId: cam, grade: "miss" }]);
  } else expect((await view()).slate.withoutPick).toEqual([]);
  const firstCorrection = timing === "after grading" ? f.week(3).publishAt : postponed.length ? early.kickoff : lastKickoff(2);
  for (const [index, [homeScore, awayScore]] of [[17, 20], [24, 21]].entries()) {
    const at = shift(index === 1 && postponed.length ? last.kickoff : firstCorrection, index * 45 * 60_000);
    await f.publish(at, [...postponed, { id: game.id, at, homeScore, awayScore }]);
    await f.drain();
    const hold = (await view()).holds.find(hold => !hold.resolvedAt)!;
    expect(hold).toMatchObject({ kind: "correction_review", gameId: game.id });
    expect(await f.admin({ idempotencyKey: `successive-${index}`, resolution: { action: "apply_correction", holdId: hold.id, reason: "Verified the newest official final" } })).toMatchObject({ status: 200 });
    if (index === 0) {
      expect((await view()).slate.withoutPick).toEqual([]);
      expect((await view()).standings.find(entry => entry.memberId === cam)).toMatchObject({ elimination: "loss", eliminatedWeek: 1 });
      if (postponed.length) {
        expect((await view()).slate.missedAt).toBeNull();
        await f.advance(last.kickoff);
        await f.drain();
        expect((await view()).slate.missedAt).toBe(early.kickoff);
      }
    }
  }
  expect((await view()).slate.withoutPick).toEqual([{ memberId: cam, grade: "miss" }]);
  expect((await view()).standings.find(entry => entry.memberId === cam)).toMatchObject({ elimination: "miss", eliminatedWeek: 2 });
});

it.each(["keep_result", "apply_correction"] as const)("preserves the miss cutoff when a late alarm discovers a correction and the commissioner chooses %s", async action => {
  const f = await survivorFixture();
  const cam = await f.join("cam");
  const a = await twoWinningWeekOne(f);
  expect(await f.pick("cam", a, 0, "cam-week-one")).toMatchObject({ status: 200 });
  await resolvedWeek(f, 1);
  const [next] = f.week(2).games;
  await f.publish(f.week(2).publishAt);
  await f.schedule(2);
  expect(await f.pick("ada", next, 0, "ada-second")).toMatchObject({ status: 200 });
  expect(await f.pick("ben", next, 0, "ben-second")).toMatchObject({ status: 200 });
  // Change Ben's Week 1 outcome only. Cam was eligible throughout the Week 2 window.
  const corrected = f.week(1).games[3];
  const cutoff = lastKickoff(2);
  const at = action === "keep_result" ? cutoff : shift(cutoff, 45 * 60_000);
  await f.publish(at, [{ id: corrected.id, at, homeScore: 17, awayScore: 20 }]);
  await f.drain();
  const view = async () => ReadSurvivorWeek.parse((await f.read("ada", 2)).body);
  const hold = (await view()).holds.find(hold => !hold.resolvedAt)!;
  expect(hold).toMatchObject({ kind: "correction_review", createdAt: at });
  await f.advance(shift(at, 1));
  expect(await f.admin({ idempotencyKey: "late-review", resolution: { action, holdId: hold.id, reason: "Reviewed the official Week 1 result after the Week 2 cutoff" } })).toMatchObject({ status: 200 });
  expect(await view()).toMatchObject({ slate: { missedAt: cutoff, missesWaived: false, withoutPick: [{ memberId: cam, grade: "miss" }] }, holds: [expect.objectContaining({ disposition: action })] });
  expect((await view()).standings.find(entry => entry.memberId === cam)).toMatchObject({ elimination: "miss", eliminatedWeek: 2 });
});

it("reconciles a reviewed pre-lock flex before any alarm when recording an official result", async () => {
  const f = await survivorFixture();
  const [, game] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  const newKickoff = shift(game.kickoff, 60 * 60_000);
  await f.advance(shift(game.kickoff, -1));
  expect(await f.revise({ seasonYear: 2026, phase: "regular", revision: 2, review: { reference: "Kickoff bulletin", reviewer: "Fixture", reason: "Game flexed later" },
    weeks: weeks.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: weeks.flatMap(week => week.games.map(g => ({ ...pickCalendarFields(g), week: week.number, kickoff: g.id === game.id ? newKickoff : g.kickoff }))) })).toEqual({ published: true });
  await f.advance(game.kickoff);
  const request = { idempotencyKey: "after-current-kickoff", resolution: { action: "record_result", gameId: game.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "Reviewed official bulletin" } };
  expect(await f.admin(request)).toMatchObject({ status: 400, body: { code: "SURVIVOR_GAME_NOT_LOCKED" } });
  expect(await f.pick("ben", game, 0, "remains-editable")).toMatchObject({ status: 200 });
  await f.advance(newKickoff);
  expect(await f.admin(request)).toMatchObject({ status: 200 });
  const decided = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(decided.slate.games.find(g => g.gameId === game.id)).toMatchObject({ kickoff: newKickoff, lockAt: newKickoff, result: { source: "commissioner" } });
  expect(decided.slate.picks).toEqual([]);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body)).toMatchObject({ rosterFrozenAt: null, slate: { picks: [] } });
  const actualKickoff = f.week(1).games.map(game => game.kickoff).filter(kickoff => kickoff > newKickoff).sort()[0];
  await f.advance(actualKickoff);
  await f.drain();
  expect(ReadSurvivorWeek.parse((await f.read("ben", 1)).body)).toMatchObject({ rosterFrozenAt: actualKickoff, viewer: { pick: { grade: "void" } }, slate: { picks: [] } });
});

it("rejects an out-of-order draft and lets only the commissioner abandon an unopened draft with an audit reason", async () => {
  const f = await survivorFixture();
  await closeWeekOne(f);
  expect(await f.draft("older", 2025)).toMatchObject({ status: 400, body: { code: "SURVIVOR_SEASON_YEAR_OUT_OF_ORDER" } });
  expect(await f.draft("mistake", 2090)).toMatchObject({ status: 200 });
  await f.advance((await f.alarms())[0].deadline);
  await f.drain();
  const projectedDraft = () => f.infrastructure.db.prepare("SELECT state FROM season_projection WHERE pool_id=? AND season_id='mistake'").bind(f.poolId).first("state");
  expect(await projectedDraft()).toBe("draft");
  expect(await f.open("mistake")).toMatchObject({ body: { code: "NFL_SCHEDULE_UNVERIFIED" } });
  const path = (id: string) => `/admin/seasons/${id}/abandon`;
  const request = { idempotencyKey: "abandon-wrong-year", reason: "Mistyped the intended NFL year" };
  expect(await f.call("ben", path("mistake"), request)).toMatchObject({ status: 403 });
  expect(await f.call("ada", path("mistake"), { ...request, reason: " " })).toMatchObject({ status: 400, body: { code: "INVALID_REQUEST" } });
  expect(await f.call("ada", path("season"), request)).toMatchObject({ status: 400, body: { code: "SEASON_NOT_DRAFT" } });
  const abandoned = await f.call("ada", path("mistake"), request);
  expect(abandoned.status).toBe(200);
  expect(await f.call("ada", path("mistake"), request)).toEqual(abandoned);
  expect(await f.call("ada", "/survivor/view")).toMatchObject({ body: { nextDraftSeason: null, activeSeason: null, closedSeasons: [{ id: "season" }] } });
  const backup = await f.backup().then(response => response.json());
  expect(backup).toMatchObject({ tables: { administration_audit: [{ action: "abandon_survivor_draft", actor_id: f.ada, subject_id: "mistake", reason: request.reason, command_id: request.idempotencyKey }] } });
  await f.advance((await f.alarms())[0].deadline);
  await f.drain();
  expect(await projectedDraft()).toBeNull();
  expect(await f.call("ada", "/admin/seasons", { seasonId: "mistake", nflSeasonYear: 2090, label: "ID reuse", idempotencyKey: "new-key" })).toMatchObject({ body: { code: "SURVIVOR_DRAFT_ID_RETIRED" } });
  expect(await f.draft("valid", rolloverSeasonYear)).toMatchObject({ status: 200 });
});

it("grades a missed pick at the last eligible lock while a locked postponement remains unresolved", async () => {
  const f = await survivorFixture();
  const [, b] = f.week(1).games;
  const last = f.week(1).games.map(game => game.kickoff).sort().at(-1)!;
  const cam = await f.join("cam");
  await twoWinningWeekOne(f);
  const at = shift(b.kickoff, -45 * 60_000);
  const postponed = [{ id: b.id, at, status: "postponed" as const }];
  await f.publish(at, postponed);
  await f.drain();
  await f.publish(last, postponed);
  await f.drain();
  const view = ReadSurvivorWeek.parse((await f.read("ada", 1)).body);
  expect(view).toMatchObject({ state: "active", currentWeek: 1, slate: { missedAt: last, settledAt: null } });
  expect(view.standings.find(entry => entry.memberId === cam)).toMatchObject({ status: "eliminated", eliminatedWeek: 1, elimination: "miss" });
  expect(view.standings.every(entry => entry.status !== "winner")).toBe(true);
});

it("fails closed when the reviewed schedule is unavailable during official adjudication", async () => {
  const f = await survivorFixture();
  const [, first] = f.week(1).games;
  expect(await f.open()).toMatchObject({ status: 200 });
  await f.advance(first.kickoff);
  await f.drain();
  await f.infrastructure.db.exec("DELETE FROM nfl_schedule_game_revision; DELETE FROM nfl_schedule_revision;");
  expect(await f.admin({ idempotencyKey: "no-current-slate", resolution: { action: "record_result", gameId: first.id, expectedResultId: null,
    result: { status: "no_contest", homeScore: null, awayScore: null }, reason: "Official evidence cannot bypass missing schedule authority" } })).toMatchObject({ status: 400, body: { code: "NFL_SCHEDULE_UNVERIFIED" } });
  expect(ReadSurvivorWeek.parse((await f.read("ada", 1)).body).slate.games.find(game => game.gameId === first.id)?.result).toBeNull();
});
