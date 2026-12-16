import type { Week } from "./schedule";

const ats = { commissioner: "Ada", members: ["Ada", "Ben"] } as const;
export const rosters = {
  superContest: ats,
  picks: ats,
  survivor: { commissioner: "Ada", members: ["Ada", "Ben", "Cam", "Dee"] },
} as const;

export type Format = keyof typeof rosters;

/** Submit before Thursday. An empty card means no submission, not an empty save. */
export function cards<F extends Format>(week: Week, format: F, member: typeof rosters[F]["members"][number]) {
  if (format === "survivor") {
    if (member === "Cam" || (member === "Dee" && week.number > 1)) return [];
    const chooseB = member === "Dee" || (member === "Ben" && week.number === 18);
    const game = week.games[chooseB ? 1 : 0];
    return [{ gameId: game.id, team: game.home }];
  }
  const games = format === "superContest" ? week.games.slice(0, 5) : week.games;
  return games.map((game, slot) => {
    const home = member === "Ada" ? slot !== 1 : slot === 1;
    return { gameId: game.id, team: home ? game.home : game.away };
  });
}
