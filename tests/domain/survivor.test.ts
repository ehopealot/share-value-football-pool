import { describe, expect, it } from "vitest";
import { gradeSurvivorPick, survivorWinners, survivorPickLocked } from "../../src/domain/survivor";

describe("SURVIVOR_V1", () => {
  it("advances only wins or official voids; ties eliminate and incomplete scores are not losses", () => {
    const grade = (homeScore: number | null, awayScore: number | null) => gradeSurvivorPick("home", { status: "final", homeScore, awayScore });
    expect([grade(27, 20), grade(17, 21), grade(17, 17), grade(17, null)]).toEqual(["win", "loss", "tie", null]);
    expect(gradeSurvivorPick("away", { status: "no_contest", homeScore: null, awayScore: null })).toBe("void");
  });

  it("uses an inclusive lock instant and fails closed with an unknown lock", () => {
    const lock = "2026-09-10T20:00:00.000Z";
    expect(survivorPickLocked(lock, "2026-09-10T19:59:59.999Z")).toBe(false);
    expect(survivorPickLocked(lock, lock)).toBe(true);
    expect(survivorPickLocked(null, lock)).toBe(true);
  });

  it("declares no premature winner, shares a wipeout, and shares Week 18 among survivors", () => {
    expect(survivorWinners(1, false, ["a", "b"], ["a"])).toEqual([]);
    expect(survivorWinners(1, true, ["a", "b"], ["a"])).toEqual(["a"]);
    expect(survivorWinners(1, true, ["a", "b"], [])).toEqual(["a", "b"]);
    expect(survivorWinners(17, true, ["a", "b"], ["a", "b"])).toEqual([]);
    expect(survivorWinners(18, true, ["a", "b"], ["a", "b"])).toEqual(["a", "b"]);
  });
});
