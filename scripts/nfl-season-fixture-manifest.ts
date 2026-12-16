import { resolve } from "node:path";

// Deliberately independent of test discovery: deleting or skipping a case must fail CI.
export const requiredFixtures = [
  "has 272 distinct matchups, one bye per team and no double bookings",
  "publishes before kickoff, crosses DST, and finishes B before the deciding A game",
  "keeps delayed and void games in the complete feed without leaking baseline finals",
  "pins player edge cases at the actual game and proposed contest cutoffs",
  "checks both sides, each spread, scores and standings for superContest",
  "checks both sides, each spread, scores and standings for picks",
  "accounts for every Survivor member, used team, miss and elimination",
  "compares unordered exact sets and rejects extra members, missing or duplicated picks, and incorrect grades",
  "rejects an extra game, a changed line and an incorrect cumulative score",
  "rejects the wrong elimination week and premature winner",
  "checks the isolated Week 18 wipeout under the proposed shared-win rule",
];

type VitestReport = { testResults: { name: string; assertionResults: { title: string; status: string }[] }[] };
export function verifyFixtures(report: VitestReport) {
  const path = resolve("tests/fixtures/nfl-season.test.ts");
  const cases = report.testResults.filter(file => resolve(file.name) === path).flatMap(file => file.assertionResults);
  for (const title of requiredFixtures) {
    const matches = cases.filter(test => test.title === title);
    if (matches.length !== 1) throw new Error(`${title}: ${matches.length ? "duplicate" : "missing"}`);
    if (matches[0].status !== "passed") throw new Error(`${title}: ${matches[0].status}`);
  }
}
