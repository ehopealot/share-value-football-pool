export const SURVIVOR_RULESET_ID = "SURVIVOR_V1";
export const SURVIVOR_LAST_WEEK = 18;

export type SurvivorResult = { status: "final" | "cancelled" | "no_contest"; homeScore: number | null; awayScore: number | null };
export type SurvivorGrade = "win" | "void" | "loss" | "tie" | "miss" | "ineligible" | "excused";
export type SurvivorElimination = "loss" | "tie" | "miss" | "ineligible";

export function gradeSurvivorPick(side: "home" | "away", result: SurvivorResult): SurvivorGrade | null {
  if (result.status !== "final") return "void";
  const { homeScore, awayScore } = result;
  if (homeScore === null || awayScore === null || ![homeScore, awayScore].every(score => Number.isSafeInteger(score) && score >= 0)) return null;
  if (homeScore === awayScore) return "tie";
  return (homeScore > awayScore) === (side === "home") ? "win" : "loss";
}

export const survivorPickLocked = (lockAt: string | null, now: string) => lockAt === null || lockAt <= now;

export function survivorWinners(week: number, settled: boolean, entering: string[], remaining: string[]): string[] {
  if (!settled) return [];
  if (remaining.length === 0) return entering;
  return remaining.length === 1 || week === SURVIVOR_LAST_WEEK ? remaining : [];
}
