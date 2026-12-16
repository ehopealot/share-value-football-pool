import type { ReplayObservation } from "./feed";
import { results, survivorWipeoutResult } from "./results";
import { weeks } from "./schedule";

const [a, b, c, d, , f] = weeks[0].games;
const finalAt = (id: string) => results.find(result => result.gameId === id)!.at;
const shift = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const rescheduledKickoff = "2026-09-14T16:00:00.000Z";
const saturdayCutoff = "2026-09-12T20:00:00.000Z";
const { gameId: wipeoutId, ...wipeout } = survivorWipeoutResult;

/** Pass only one variant's observations into a fresh replay, never into the baseline. */
export const replayVariants = {
  movingLine: [{ id: a.id, at: shift(weeks[0].publishAt, 20 * 60_000), homeLine: -7.5 }],
  survivorTie: [{ id: b.id, at: finalAt(b.id), homeScore: 17, awayScore: 17 }],
  wipeout: [{ id: wipeoutId, ...wipeout }],
  postponed: [
    { id: c.id, at: shift(c.kickoff, 30 * 60_000), status: "postponed" },
    { id: c.id, at: shift(c.kickoff, 60 * 60_000), status: "scheduled", commenceTime: rescheduledKickoff },
    { id: c.id, at: rescheduledKickoff, status: "in_progress", commenceTime: rescheduledKickoff },
    { id: c.id, at: shift(rescheduledKickoff, 4 * 3_600_000), status: "final", commenceTime: rescheduledKickoff, homeScore: 24, awayScore: 21 }
  ],
  void: [{ id: d.id, at: finalAt(d.id), status: "no_contest" }],
  survivorVoid: [{ id: b.id, at: finalAt(b.id), status: "no_contest" }],
  correctedScore: [{ id: c.id, at: shift(finalAt(a.id), 20 * 60_000), homeScore: 25, awayScore: 21 }]
} as const satisfies Record<string, readonly ReplayObservation[]>;

/** External player actions for future format drivers; no pick or grade is written by the harness. */
export const playerVariants = {
  repeatTeam: { week: 2, at: weeks[1].publishAt, gameId: weeks[1].games.find(game => game.home === a.home)!.id, team: a.home },
  sixthAtsPick: { week: 1, at: weeks[0].publishAt, gameId: f.id, team: f.home },
  duplicateGame: { week: 1, at: weeks[0].publishAt, gameId: a.id, team: a.away },
  partialCard: { week: 1, omitGameId: a.id },
  missedThursday: { week: 1, omitGameId: b.id, lateAttemptAt: b.kickoff, team: b.away },
  saturdayBoundary: { week: 1, gameId: a.id, team: a.away, before: shift(saturdayCutoff, -1), at: saturdayCutoff },
  lastSecondEdit: { week: 1, gameId: b.id, team: b.home, before: shift(b.kickoff, -1), at: b.kickoff }
} as const;
