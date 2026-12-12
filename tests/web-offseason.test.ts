import { expect, it } from "vitest";
import { completedSeason } from "../src/web/pages/SeasonResults";

it("keeps the last result during draft setup but not after opening", () => {
  const closed = { id: "last" };
  const pool = { activeSeason: null, latestClosedSeason: closed, nextDraftSeason: { id: "next" } };
  expect(completedSeason(pool)).toBe(closed);
  expect(completedSeason({ ...pool, activeSeason: pool.nextDraftSeason })).toBeNull();
  expect(completedSeason({ ...pool, latestClosedSeason: null })).toBeNull();
});
