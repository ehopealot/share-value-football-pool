import { weeks } from "./schedule";

// Driver-only inputs: release scores four hours after kickoff, never with the slate.
const finals = [[27, 20], [17, 21], [24, 21], [20, 17], [24, 21]];
export const results = weeks.flatMap(week => week.games.map((game, slot) => {
  const [homeScore, awayScore] = finals[slot] ?? [24, 20];
  const at = new Date(Date.parse(game.kickoff) + 4 * 3_600_000).toISOString();
  return { at, gameId: game.id, homeScore, awayScore };
})).sort((a, b) => a.at.localeCompare(b.at));
