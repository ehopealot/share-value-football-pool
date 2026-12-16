import type { ProviderOutcome } from "../odds/types";

/** Local replay transport only; the production HTTP contract does not expose it. */
export const nflReplayPrefix = "/__local-test/nfl-replay";
export type ReplayAlarm = { poolSlug: string; deadline: string };
export type ReplayEvidence = {
  currentTime: string;
  lastSuccessAt: string | null;
  events: Array<{ eventId: string; startsAt: string; homeTeam: string; awayTeam: string; status: string; homeScore: number | null; awayScore: number | null; correctionVersion: string; finalizedAt: string | null; omittedAt: string | null }>;
  offers: Array<{ eventId: string; market: string; canonicalBook: string; retrievedAt: string; offerVersion: string; policyVersion: string; outcomes: ProviderOutcome[] }>;
};
