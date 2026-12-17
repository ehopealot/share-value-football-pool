import { deepStrictEqual } from "node:assert/strict";
import { weeks, type Week } from "./schedule";
import type { Format } from "./actions";

// Reviewed independently of the card builder, result feed and application grader.
// Each tuple is [selected side, signed line, expected grade]. F repeats for the rest.
const atsKey = {
  Ada: [["home", -3, "win"], ["away", 2.5, "win"], ["home", -3, "push"], ["home", 3.5, "win"], ["home", -6.5, "loss"], ["home", -1.5, "win"]],
  Ben: [["away", 3, "loss"], ["home", -2.5, "loss"], ["away", 3, "push"], ["away", -3.5, "loss"], ["away", 6.5, "win"], ["away", 1.5, "loss"]],
} as const;

function atsAnswers(week: Week, allGames: boolean) {
  const count = allGames ? week.games.length : 5;
  const picks = (["Ada", "Ben"] as const).flatMap(member => week.games.slice(0, count).map((game, slot) => {
    const [side, line, grade] = atsKey[member][Math.min(slot, 5)];
    return { member, gameId: game.id, team: game[side], line, grade };
  }));
  // Each card splits the available points between opposite sides. Ben always gets 1½.
  const played = allGames ? weeks.slice(0, week.number).reduce((sum, w) => sum + w.games.length, 0) : 5 * week.number;
  const benTotal = week.number * 1.5;
  return { picks, standings: [
    { member: "Ada", points: count - 1.5, total: played - benTotal, rank: 1 },
    { member: "Ben", points: 1.5, total: benTotal, rank: 2 },
  ] };
}

const winningTeams = "TEN LAR LAC CAR DAL TB DEN CLE SF JAX HOU DET PIT LV CIN CHI MIA IND".split(" ");
export type SurvivorCheckpoint = "final" | "beforeLastFinal" | "wipeoutSharedWin" | "weekOneTie";
function survivorAnswers(week: Week, checkpoint: SurvivorCheckpoint = "final") {
  const pending = checkpoint === "beforeLastFinal";
  const wipeout = checkpoint === "wipeoutSharedWin";
  const deeResult = checkpoint === "weekOneTie" ? "tie" : "loss";
  const n = week.number;
  const last = n === 18;
  const used = winningTeams.slice(0, n);
  const picks = [
    { member: "Ada", gameId: week.games[0].id, team: used[n - 1], grade: pending ? "pending" : wipeout ? "loss" : "win" },
    { member: "Ben", gameId: week.games[last ? 1 : 0].id, team: last ? "ATL" : used[n - 1], grade: last ? "loss" : "win" },
  ];
  if (n === 1) picks.push({ member: "Dee", gameId: week.games[1].id, team: "TB", grade: deeResult });
  return { picks, standings: [
    { member: "Ada", used: pending ? used.slice(0, -1) : used, status: pending ? "pending" : last ? "winner" : "alive", eliminatedWeek: wipeout ? 18 : null, reason: wipeout ? "loss" : null },
    { member: "Ben", used: last ? [...used.slice(0, -1), "ATL"] : [...used], status: wipeout ? "winner" : last ? "eliminated" : "alive", eliminatedWeek: last ? 18 : null, reason: last ? "loss" : null },
    { member: "Cam", used: [], status: "eliminated", eliminatedWeek: 1, reason: "miss" },
    { member: "Dee", used: ["TB"], status: "eliminated", eliminatedWeek: 1, reason: deeResult },
  ] };
}

export const survivorBeforeLastFinal = survivorAnswers(weeks[17], "beforeLastFinal");
type Survivor = ReturnType<typeof survivorAnswers>;
type Ats = ReturnType<typeof atsAnswers>;
export function expectedWeek(format: "survivor", number: number): Survivor;
export function expectedWeek(format: "superContest" | "picks", number: number): Ats;
export function expectedWeek(format: Format, number: number): Survivor | Ats;
export function expectedWeek(format: Format, number: number) {
  const week = weeks[number - 1];
  if (!week) throw new Error(`Unknown week ${number}`);
  return format === "survivor" ? survivorAnswers(week) : atsAnswers(week, format === "picks");
}

// The driver projects actual application reads into these rows. Never collapse
// duplicates into a map before comparing: two picks for one game must fail.
type Row = { member: string; gameId?: string };
export function checkWeek(format: Format, number: number, actual: { picks: Row[]; standings: Row[] }, checkpoint: SurvivorCheckpoint = "final") {
  if (checkpoint !== "final" && (format !== "survivor" || number !== (checkpoint === "weekOneTie" ? 1 : 18))) throw new Error("Invalid checkpoint");
  const expected = checkpoint === "final" ? expectedWeek(format, number) : survivorAnswers(weeks[number - 1], checkpoint);
  for (const section of ["picks", "standings"] as const) {
    const label = `${format} week ${number} ${checkpoint} ${section}`;
    const key = (row: Row) => row.gameId ? `${row.member} ${row.gameId}` : row.member;
    const remaining = new Map<string, Row[]>();
    for (const row of actual[section]) {
      const rows = remaining.get(key(row));
      if (rows) rows.push(row);
      else remaining.set(key(row), [row]);
    }
    for (const row of expected[section]) {
      const observed = remaining.get(key(row)) ?? [];
      const kind = observed.length > 1 ? "duplicate " : "";
      deepStrictEqual(observed, [row], `${label}: ${kind}${key(row)} expected ${JSON.stringify([row])}, actual ${JSON.stringify(observed)}`);
      remaining.delete(key(row));
    }
    for (const [unexpected, observed] of remaining) {
      throw new Error(`${label}: unexpected ${unexpected} expected [], actual ${JSON.stringify(observed)}`);
    }
  }
}
