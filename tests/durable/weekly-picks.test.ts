import { runInDurableObject } from "cloudflare:test";
import { backupPools, decodeBackupKey } from "../../src/worker/backup-cron";
import { nflReplayPrefix } from "../../src/worker/nfl-season-replay-contract";
import { describe, expect, it } from "vitest";
import { shift, survivorFixture } from "../fixtures/survivor-pool";
import { ReadSurvivorWeek, ReadSurvivorSeason } from "../../src/contracts/survivor";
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

it.each(["survivorTie", "survivorVoid"] as const)("uses verified terminal provider evidence for %s", async (variant) => {
  const f = await survivorFixture();
  const [a, b] = f.week(1).games;
  await f.publish(f.week(1).publishAt);
  await f.schedule(1);
  await f.open();
  await f.pick("ada", a, 0, "ada-a");
  await f.pick("ben", b, 0, "ben-b");
  await f.publish(settleAt(1), replayVariants[variant]);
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
