import { describe, expect, it } from "vitest";
import { weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { cards, rosters } from "../../e2e/fixtures/nfl-season/actions";
import { results, survivorWipeoutResult } from "../../e2e/fixtures/nfl-season/results";
import { checkWeek, expectedWeek, survivorBeforeLastFinal } from "../../e2e/fixtures/nfl-season/answers";
import { replaySnapshot } from "../../e2e/fixtures/nfl-season/feed";
import { playerVariants, replayVariants } from "../../e2e/fixtures/nfl-season/variations";

const games = weeks.flatMap(w => w.games);

describe("synthetic NFL calendar", () => {
  it("has 272 distinct matchups, one bye per team and no double bookings", () => {
    expect(weeks).toHaveLength(18);
    expect(games).toHaveLength(272);
    expect(new Set(games.map(g => g.id)).size).toBe(272);
    expect(new Set(games.map(g => [g.home, g.away].sort().join("/"))).size).toBe(272);
    expect(weeks.map(w => w.games.length)).toEqual([16, 16, 16, 16, 13, 15, 15, 15, 14, 14, 14, 14, 14, 16, 16, 16, 16, 16]);
    const teams = games.flatMap(g => [g.home, g.away]);
    expect(new Set(teams).size).toBe(32);
    for (const team of new Set(teams)) {
      expect(team).toMatch(/^[A-Z]{2,3}$/);
      expect(teams.filter(t => t === team)).toHaveLength(17);
    }
    for (const week of weeks) {
      expect(new Set(week.games.flatMap(g => [g.home, g.away])).size).toBe(week.games.length * 2);
    }
  });

  it("publishes before kickoff, crosses DST, and finishes B before the deciding A game", () => {
    expect(weeks[0].games[1].kickoff).toBe("2026-09-11T00:20:00.000Z"); // Thu 5:20pm Pacific
    expect(weeks[8].games[1].kickoff).toBe("2026-11-06T01:20:00.000Z");
    expect(weeks[7].games[2].kickoff).toBe("2026-11-01T14:30:00.000Z"); // early international Sunday after fall-back
    expect(results).toHaveLength(272);
    expect(results.map(r => r.at)).toEqual(results.map(r => r.at).sort());
    for (const [i, week] of weeks.entries()) {
      for (const game of week.games) {
        const finals = results.filter(r => r.gameId === game.id);
        expect(finals).toHaveLength(1);
        expect(week.publishAt < game.kickoff && game.kickoff < finals[0].at).toBe(true);
        if (weeks[i + 1]) expect(finals[0].at < weeks[i + 1].publishAt).toBe(true);
        expect(game).not.toHaveProperty("homeScore");
      }
    }
    expect(results.at(-1)?.gameId).toBe(weeks[17].games[0].id);
  });
});

describe("as-of replay variants", () => {
  it("keeps delayed and void games in the complete feed without leaking baseline finals", () => {
    const [postponed, rescheduled, resumed, final] = replayVariants.postponed;
    const read = (at: string) => replaySnapshot(at, replayVariants.postponed).find(event => event.id === postponed.id);
    expect(read(postponed.at)).toMatchObject({ status: "postponed", commenceTime: weeks[0].games[2].kickoff });
    expect(read(rescheduled.at)).toMatchObject({ status: "scheduled", commenceTime: rescheduled.commenceTime });
    expect(read(resumed.at)).toMatchObject({ status: "in_progress" });
    expect(read(results.find(result => result.gameId === postponed.id)!.at)).not.toHaveProperty("homeScore");
    expect(read(final.at)).toMatchObject({ status: "final", homeScore: 24, awayScore: 21 });
    const [voided] = replayVariants.void;
    const snapshot = replaySnapshot(weeks[1].publishAt, replayVariants.void);
    const baseline = replaySnapshot(weeks[1].publishAt);
    expect(snapshot.map(event => event.id)).toEqual(baseline.map(event => event.id));
    expect(snapshot.find(event => event.id === voided.id)).toMatchObject({ status: "no_contest" });
    expect(snapshot.find(event => event.id === voided.id)).not.toHaveProperty("awayScore");
    expect(baseline.find(event => event.id === voided.id)).toMatchObject({ status: "final", awayScore: 17 });
  });

  it("pins player edge cases at the actual game and proposed contest cutoffs", () => {
    const [a, b, , , , f] = weeks[0].games;
    expect(playerVariants.repeatTeam.team).toBe(cards(weeks[0], "survivor", "Ada")[0].team);
    expect(weeks[1].games.find(game => game.id === playerVariants.repeatTeam.gameId)?.home).toBe(a.home);
    expect(playerVariants.sixthAtsPick.gameId).toBe(f.id);
    expect(cards(weeks[0], "superContest", "Ada").map(pick => pick.gameId)).not.toContain(f.id);
    expect(playerVariants.duplicateGame).toMatchObject({ gameId: a.id, team: a.away });
    expect(playerVariants.partialCard.omitGameId).toBe(a.id);
    expect(playerVariants.missedThursday).toMatchObject({ omitGameId: b.id, lateAttemptAt: b.kickoff });
    expect(playerVariants.saturdayBoundary).toMatchObject({ gameId: a.id, before: "2026-09-12T19:59:59.999Z", at: "2026-09-12T20:00:00.000Z" });
    expect(playerVariants.lastSecondEdit).toMatchObject({ gameId: b.id, before: "2026-09-11T00:19:59.999Z", at: b.kickoff });
  });
});

describe("scripted cards vs independent answer key", () => {
  it.each(["superContest", "picks"] as const)("checks both sides, each spread, scores and standings for %s", format => {
    expect(rosters[format]).toEqual({ commissioner: "Ada", members: ["Ada", "Ben"] });
    const totals = { Ada: 0, Ben: 0 };
    for (const week of weeks) {
      const answers = expectedWeek(format, week.number);
      const count = format === "superContest" ? 5 : week.games.length;
      expect(answers.picks).toHaveLength(2 * count);
      expect(answers.standings).toHaveLength(2);
      for (const member of rosters[format].members) {
        const card = cards(week, format, member);
        expect(card).toHaveLength(count);
        expect(new Set(card.map(p => p.gameId)).size).toBe(count);
        let points = 0;
        for (const pick of card) {
          const game = week.games.find(g => g.id === pick.gameId)!;
          const result = results.find(r => r.gameId === pick.gameId)!;
          expect([game.home, game.away]).toContain(pick.team);
          const home = pick.team === game.home;
          const line = home ? game.homeLine : -game.homeLine;
          const margin = (home ? result.homeScore - result.awayScore : result.awayScore - result.homeScore) + line;
          const grade = margin > 0 ? "win" : margin < 0 ? "loss" : "push";
          expect(answers.picks).toContainEqual({ member, ...pick, line, grade });
          points += margin > 0 ? 1 : margin < 0 ? 0 : 0.5;
        }
        totals[member] += points;
        expect(answers.standings).toContainEqual({ member, points, total: totals[member], rank: member === "Ada" ? 1 : 2 });
      }
    }
    expect(totals).toEqual({ Ada: format === "superContest" ? 63 : 245, Ben: 27 });
  });

  it("accounts for every Survivor member, used team, miss and elimination", () => {
    expect(rosters.survivor).toEqual({ commissioner: "Ada", members: ["Ada", "Ben", "Cam", "Dee"] });
    const used = new Map<string, string[]>();
    for (const week of weeks) {
      const answers = expectedWeek("survivor", week.number);
      expect(answers.standings).toHaveLength(4);
      expect(answers.picks).toHaveLength(week.number === 1 ? 3 : 2);
      for (const member of rosters.survivor.members) {
        const picks = cards(week, "survivor", member);
        expect(picks).toHaveLength(member === "Cam" || (member === "Dee" && week.number > 1) ? 0 : 1);
        for (const pick of picks) {
          const game = week.games.find(g => g.id === pick.gameId)!;
          const result = results.find(r => r.gameId === pick.gameId)!;
          expect(pick.team).toBe(game.home);
          expect(used.get(member) ?? []).not.toContain(pick.team);
          used.set(member, [...(used.get(member) ?? []), pick.team]);
          expect(answers.picks).toContainEqual({ member, ...pick, grade: result.homeScore > result.awayScore ? "win" : "loss" });
        }
        const eliminatedWeek = member === "Cam" || member === "Dee" ? 1 : member === "Ben" && week.number === 18 ? 18 : null;
        expect(answers.standings).toContainEqual({
          member, used: used.get(member) ?? [], eliminatedWeek,
          status: eliminatedWeek !== null ? "eliminated" : week.number === 18 ? "winner" : "alive",
          reason: eliminatedWeek === null ? null : member === "Cam" ? "miss" : "loss"
        });
      }
    }
    expect(weeks[1].games.some(g => g.home === weeks[0].games[0].home)).toBe(true);
    expect(survivorBeforeLastFinal.standings.map(s => s.status)).toEqual(["pending", "eliminated", "eliminated", "eliminated"]);
    expect(survivorBeforeLastFinal.standings[0].used).toEqual(expectedWeek("survivor", 17).standings[0].used);
    expect(survivorBeforeLastFinal.standings[1].used).toEqual(expectedWeek("survivor", 18).standings[1].used);
    expect(expectedWeek("survivor", 18).standings.map(s => s.status)).toEqual(["winner", "eliminated", "eliminated", "eliminated"]);
  });
});

describe("replay comparison", () => {
  it("compares unordered exact sets and rejects extra members, missing or duplicated picks, and incorrect grades", () => {
    const actual = expectedWeek("picks", 5);
    actual.picks.reverse();
    checkWeek("picks", 5, actual);
    const pick = actual.picks[0];
    const where = new RegExp(`picks week 5.*${pick.member}.*${pick.gameId}`);
    expect(() => checkWeek("picks", 5, { ...actual, picks: actual.picks.slice(1) })).toThrow(where);
    const conflicting = { ...pick, grade: "push" };
    expect(() => checkWeek("picks", 5, { ...actual, picks: [...actual.picks, conflicting] })).toThrow(
      `duplicate ${pick.member} ${pick.gameId} expected [${JSON.stringify(pick)}], actual [${JSON.stringify(pick)},${JSON.stringify(conflicting)}]`
    );
    const extra = { ...actual.standings[0], member: "Extra" };
    expect(() => checkWeek("picks", 5, { ...actual, standings: [...actual.standings, extra] })).toThrow(
      `unexpected Extra expected [], actual [${JSON.stringify(extra)}]`
    );
    pick.grade = "push";
    expect(() => checkWeek("picks", 5, actual)).toThrow(where);
  });

  it("rejects an extra game, a changed line and an incorrect cumulative score", () => {
    const actual = expectedWeek("superContest", 18);
    const extra = { ...actual.picks[0], gameId: "sim-2026-18-F" };
    expect(() => checkWeek("superContest", 18, { ...actual, picks: [...actual.picks, extra] })).toThrow(/unexpected Ada sim-2026-18-F expected \[\], actual .*sim-2026-18-F/);
    actual.picks[0].line = 3;
    expect(() => checkWeek("superContest", 18, actual)).toThrow(/Ada sim-2026-18-A.*expected.*actual/);
    actual.picks[0].line = -3;
    actual.standings[0].total = 62.5;
    expect(() => checkWeek("superContest", 18, actual)).toThrow(/standings.*Ada.*expected.*actual/);
  });

  it("rejects the wrong elimination week and premature winner", () => {
    const actual = expectedWeek("survivor", 18);
    checkWeek("survivor", 18, survivorBeforeLastFinal, "beforeLastFinal");
    survivorBeforeLastFinal.standings[0].status = "winner";
    try {
      expect(() => checkWeek("survivor", 18, survivorBeforeLastFinal, "beforeLastFinal")).toThrow(/survivor week 18.*standings.*Ada.*pending.*winner/);
    } finally {
      survivorBeforeLastFinal.standings[0].status = "pending";
    }
    actual.standings[1].eliminatedWeek = 17;
    expect(() => checkWeek("survivor", 18, actual)).toThrow(/survivor week 18.*Ben/);
  });

  it("checks the isolated Week 18 wipeout under the proposed shared-win rule", () => {
    const actual = expectedWeek("survivor", 18);
    const [ada, ben] = actual.picks;
    const baselineFinal = results.find(r => r.gameId === ada.gameId)!;
    expect(baselineFinal.homeScore).toBeGreaterThan(baselineFinal.awayScore);
    expect(survivorWipeoutResult).toEqual({ ...baselineFinal, homeScore: 20, awayScore: 27 });
    expect(results.find(r => r.gameId === ben.gameId)).toMatchObject({ homeScore: 17, awayScore: 21 });
    ada.grade = "loss";
    actual.standings[0].eliminatedWeek = 18;
    actual.standings[0].reason = "loss";
    expect(() => checkWeek("survivor", 18, actual, "wipeoutSharedWin")).toThrow(/survivor week 18.*standings.*Ada|survivor week 18.*standings.*Ben/);
    actual.standings[1].status = "winner";
    checkWeek("survivor", 18, actual, "wipeoutSharedWin");
  });
});
