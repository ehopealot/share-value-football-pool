import { describe, expect, it } from "vitest";
import { parseOfficialWeek, verifySchedule } from "../scripts/nfl-calendar";
import { prepareReviewedNflSchedule } from "../src/odds/nfl-schedule";
import { weeks } from "../e2e/fixtures/nfl-season/schedule";

const game = { id: "game-1", season: 2026, seasonType: "REG", week: 1, weekType: "REG", status: "SCHEDULED",
  homeTeam: { fullName: "Los Angeles Rams" }, awayTeam: { fullName: "San Francisco 49ers" }, time: null };
function page(row = game) {
  const query = { queryKey: ["useFetchFootballWeeklyGameDetails", { season: "2026", seasonType: "REG", week: 1 }], state: { data: [row] } };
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
