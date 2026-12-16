import type { ProviderEvent } from "../../../src/odds/types";
import { results } from "./results";
import { weeks } from "./schedule";

export type ReplayObservation = Pick<ProviderEvent, "id"> & Partial<Pick<ProviderEvent, "commenceTime" | "status" | "homeScore" | "awayScore">> & { at: string; homeLine?: number };

/** Driver-side only. Every poll includes all previously published events, even finals. */
export function replaySnapshot(asOf: string, observations: readonly ReplayObservation[] = []): ProviderEvent[] {
  const finals = new Map(results.filter(result => result.at <= asOf).map(result => [result.gameId, result]));
  return weeks.filter(week => week.publishAt <= asOf).flatMap(week => week.games.map(game => {
    const final = finals.get(game.id);
    const event: ProviderEvent = {
      id: game.id, sport: "nfl", commenceTime: game.kickoff, homeTeam: game.home, awayTeam: game.away, postseason: false,
      status: final ? "final" : game.kickoff <= asOf ? "in_progress" : "scheduled",
      ...(final && { homeScore: final.homeScore, awayScore: final.awayScore }), bookmakers: []
    };
    let homeLine = game.homeLine;
    for (const observation of observations) {
      if (observation.id !== game.id || observation.at > asOf) continue;
      const { id: _id, at: _at, homeLine: override, ...facts } = observation;
      Object.assign(event, facts);
      homeLine = override ?? homeLine;
    }
    if (event.status !== "final") { delete event.homeScore; delete event.awayScore; }
    event.bookmakers = ([["FanDuel", homeLine + 1], ["DraftKings", homeLine]] as const).map(([book, line]) => ({
      key: book.toLowerCase(), title: book, markets: [{ key: "spread", outcomes: [
        { name: game.home, price: -110, point: line }, { name: game.away, price: -110, point: -line }
      ] }]
    }));
    return event;
  }));
}