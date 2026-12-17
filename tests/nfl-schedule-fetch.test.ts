import { describe, expect, it } from "vitest";
import { nflWeekUrl, parseOfficialWeek, refreshWeek, verifySchedule } from "../scripts/nfl-calendar";
import { nflTeamName, prepareReviewedNflSchedule } from "../src/odds/nfl-schedule";
import { weeks } from "../e2e/fixtures/nfl-season/schedule";

const game = { id: "game-1", season: 2026, seasonType: "REG", week: 1, weekType: "REG", status: "SCHEDULED",
  homeTeam: { fullName: "Los Angeles Rams" }, awayTeam: { fullName: "San Francisco 49ers" }, time: null };
function page(row = game) { return weeklyPage(1, [row]); }
function weeklyPage(week: number, data: unknown[]) {
  const query = { queryKey: ["useFetchFootballWeeklyGameDetails", { season: "2026", seasonType: "REG", week }], state: { data } };
  const payload = `4a:${JSON.stringify(["$", "$L1", null, { state: { queries: [query] } }])}\n`;
  return [payload.slice(0, 30), payload.slice(30)].map(chunk => `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`).join("");
}
const slate = weeks.flatMap(w => w.games.map(g => ({ id: g.id.replace("sim-", "game-"), week: w.number, home: g.home, away: g.away, kickoff: g.kickoff })));
const code = (team: string) => team === "LAR" ? "LA" : team;
const csv = ["game_id,season,game_type,week,more", "2026_01_NE_SEA,2026,PRE,1,ignored", "2025_01_NE_SEA,2025,REG,1,ignored",
  ...slate.map(g => `2026_${String(g.week).padStart(2, "0")}_${code(g.away)}_${code(g.home)},2026,REG,${g.week},unused`)].join("\r\n");

describe("NFL calendar acquisition", () => {
  it("reads only the requested official regular-season week and never assigns a time to a TBD game", () => {
    expect(parseOfficialWeek(page(), 2026, 1)).toEqual([{ id: "game-1", week: 1, home: "LAR", away: "SF", kickoff: null }]);
    expect(() => parseOfficialWeek(page(), 2026, 2)).toThrow();
    expect(() => parseOfficialWeek(page({ ...game, seasonType: "POST" }), 2026, 1)).toThrow();
    expect(() => parseOfficialWeek(page({ ...game, status: "POSTPONED" }), 2026, 1)).toThrow();
    expect(() => parseOfficialWeek("layout changed", 2026, 1)).toThrow();
  });

  it("refreshes only the selected week from a reviewed calendar and keeps prior decisions intact", async () => {
    const prior = verifySchedule(2026, slate, csv);
    prior.review = { ...prior.review, reviewer: "Fixture", reason: "Initial review" };
    prior.games[0].status = "postponed";
    const late = prior.games.filter(g => g.week === 18);
    const rows = late.map(g => ({ ...game, id: g.id, week: 18, time: g.kickoff,
      homeTeam: { fullName: nflTeamName(g.home) }, awayTeam: { fullName: nflTeamName(g.away) } }));
    rows[2].time = null; // never erase a previously reviewed kickoff
    late[0].providerEventId = "verified-42";
    late[0].kickoff = null;
    late[1].status = "cancelled";
    late[1].kickoff = null;
    const download = async (url: string) => {
      expect(url).toBe(nflWeekUrl(2026, 18)); // Week 1 is no longer SCHEDULED
      return weeklyPage(18, rows);
    };
    const draft = await refreshWeek(prior, 18, download);
    expect(draft.games).toEqual(prior.games.map(g => g.id === late[0].id ? { ...g, kickoff: rows[0].time } : g));
    expect(draft.revision).toBe(2);
    expect(draft.review).toMatchObject({ reviewer: "", reason: "" });
    expect(late[0].kickoff).toBeNull();
    expect(() => prepareReviewedNflSchedule(draft)).toThrow();
    await expect(refreshWeek(draft, 18, download)).rejects.toThrow();
    await expect(refreshWeek({ ...draft, review: prior.review }, 18, download)).rejects.toThrow(/no new TBD/);
    await expect(refreshWeek(prior, 18, async () => weeklyPage(18, rows.slice(1)))).rejects.toThrow();
    await expect(refreshWeek(prior, 18, async () => weeklyPage(18, [...rows, rows[0]]))).rejects.toThrow();
    rows[0].status = "UNKNOWN";
    await expect(refreshWeek(prior, 18, download)).rejects.toThrow();
    rows[0].status = "SCHEDULED";
    rows[0].id = "another-game";
    await expect(refreshWeek(prior, 18, download)).rejects.toThrow();
    rows[0].id = late[0].id;
    [rows[0].homeTeam, rows[0].awayTeam] = [rows[0].awayTeam, rows[0].homeTeam];
    await expect(refreshWeek(prior, 18, download)).rejects.toThrow();
  });

  it("produces an importable draft only after matching every week and oriented matchup", () => {
    const draft = verifySchedule(2026, slate, csv);
    expect(draft.games).toHaveLength(272);
    expect(draft.games.every(g => g.providerEventId === null)).toBe(true);
    expect(() => prepareReviewedNflSchedule(draft)).toThrow(); // a draft isn't publication approval
    const reviewed = { ...draft, review: { ...draft.review, reviewer: "Fixture", reason: "Unit test" } };
    expect(prepareReviewedNflSchedule(reviewed).report.gameCount).toBe(272);
    expect(() => verifySchedule(2026, slate, csv.replace("01_BAL_TEN", "01_TEN_BAL"))).toThrow(/Week 1/);
    expect(() => verifySchedule(2026, slate, csv.replace("01_BAL_TEN,2026,REG,1", "02_BAL_TEN,2026,REG,2"))).toThrow(/Week 2/);
    expect(() => verifySchedule(2026, slate, csv + "\n2026_01_BAL_TEN,2026,REG,1,duplicate")).toThrow();
    expect(() => verifySchedule(2026, slate.slice(1), csv)).toThrow();
  });
});
