import { expect, it } from "vitest";
import { projectedMicros, projectionSummary } from "../src/web/projected-pnl";

type Ticket = Parameters<typeof projectedMicros>[0];
const first = { eventId: "a", eventStartsAt: "2026-09-06T18:00:00Z", market: "moneyline", selection: "home", originalOdds: 100 };
const last = { ...first, eventId: "b", eventStartsAt: "2026-09-06T20:00:00Z" };
const wager = { status: "open", type: "parlay", riskMicros: "1000000", acceptedOdds: 300, legs: [last, first] } as Ticket;
const winning = { home: 7, away: 0 };
const scores = new Map([["a", winning], ["b", winning]]);

it("projects multiple open legs but requires the latest kickoff to be open", () => {
  expect(projectedMicros(wager, scores)).toBe(3000000n);
  expect(projectedMicros({ ...wager, legs: [{ ...wager.legs![0]!, grade: "win" }, wager.legs![1]!] }, scores)).toBeUndefined();
  expect(projectedMicros({ ...wager, hiddenLegCount: 1 }, scores)).toBeUndefined();
});
it.each(["parlay", "teaser"] as const)("projects an early %s loss without needing the remaining scores", type => {
  const ticket = { ...wager, type, legs: wager.legs!.map(leg => ({ ...leg, market: "spread", adjustedLine: "3" })) };
  const losing = new Map([["a", { home: 0, away: 7 }]]);
  expect(projectedMicros(ticket, losing)).toBe(-1000000n);
  expect(projectedMicros({ ...ticket, legs: [ticket.legs[1]!], hiddenLegCount: 1 }, losing)).toBe(-1000000n);
  expect(projectedMicros(ticket, new Map([["a", winning]]))).toBeUndefined();
});
it("preserves graded legs and distinguishes refunds from missing scores", () => {
  const single = { ...wager, type: "straight" as const, legs: [wager.legs![0]!] };
  expect(projectedMicros(single, new Map())).toBeUndefined();
  expect(projectedMicros(single, new Map([["b", { home: 0, away: 0 }]]))).toBe(0n);
  expect(projectedMicros({ ...wager, legs: [wager.legs![0]!, { ...wager.legs![1]!, grade: "loss" }] }, scores)).toBe(-1000000n);
});
it("sums only gradeable tickets before rounding", () => {
  expect(projectionSummary([undefined])).toBe("Projected —");
  expect(projectionSummary([4000n, undefined, 4000n])).toBe("Projected +0.01 shares");
  expect(projectionSummary([-1000000n])).toBe("Projected -1.00 shares");
});
