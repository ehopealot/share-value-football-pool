import type { ReadActivity } from "../contracts/http";
import { gradeLeg, gradeTeaser } from "../domain/grading";
import { formatMicros } from "../domain/fixed-point";
import { americanProfitMicros } from "../domain/odds";
import { gradeParlay, PARLAY_RULESET_ID, type ParlayLeg } from "../domain/parlay";
import type { TeaserPoints } from "../domain/teaser-table";
import type { LegGrade, TeaserLeg } from "../domain/types";

type Wager = ReadActivity["activity"]["wagers"][number];
export type Scores = ReadonlyMap<string, { home: number; away: number }>;
export const emptyScores: Scores = new Map();

export function projectedMicros(wager: Wager, scores: Scores): bigint | undefined {
  const legs = wager.legs;
  if (wager.status !== "open" || !legs?.length || !wager.riskMicros) return;
  try {
    const grades = legs.map((leg): LegGrade => {
      if (leg.grade) return ["win", "loss", "push", "void"].includes(leg.grade) ? leg.grade as LegGrade : "pending";
      const score = scores.get(leg.eventId);
      if (!score) return "pending";
      const line = leg.adjustedLine ?? leg.originalLine;
      return gradeLeg({ market: leg.market, selection: leg.selection, ...(line === undefined ? {} : { line: Number(line) }) } as TeaserLeg, { ...score, status: "final" });
    });
    const risk = BigInt(wager.riskMicros);
    if (wager.type !== "straight" && grades.includes("loss")) return -risk;
    if (wager.hiddenLegCount || grades.includes("pending")) return;
    const lastStart = Math.max(...legs.map(leg => Date.parse(leg.eventStartsAt)));
    if (!legs.some(leg => Date.parse(leg.eventStartsAt) === lastStart && !leg.grade && scores.has(leg.eventId))) return;
    if (grades[0] === "loss") return -risk;
    const result = wager.type === "teaser" ? gradeTeaser(grades, Number(legs[0]!.teaserAdjustment) as TeaserPoints)
      : wager.type === "parlay" ? (!wager.rulesetVersion || wager.rulesetVersion === PARLAY_RULESET_ID) ? gradeParlay(grades, legs as ParlayLeg[]) : undefined
      : { outcome: grades[0] === "win" ? "win" : "refund", odds: wager.acceptedOdds };
    if (!result) return;
    if (result.outcome === "refund") return 0n;
    return result.outcome === "win" && result.odds !== undefined ? americanProfitMicros(risk, result.odds) : undefined;
  } catch { return undefined; } // Incomplete or unsupported ticket terms cannot be priced.
}

export function formatProjection(value?: bigint): string {
  return value === undefined ? "—" : `${value > 0n ? "+" : ""}${formatMicros(value, 2)}`;
}

export function projectionSummary(values: Iterable<bigint | undefined>): string {
  let total: bigint | undefined;
  for (const value of values) if (value !== undefined) total = (total ?? 0n) + value;
  return total === undefined ? "Projected —" : `Projected ${total === 0n ? "+" : ""}${formatProjection(total)} shares`;
}
