import type { D1Database } from "@cloudflare/workers-types";
import { z } from "zod";
import { NFL_REPLAY_CLOCK_KEY } from "../platform/local-replay-clock";
import { providerStatus } from "../contracts/provider";

// Stable franchise IDs, not provider display names. A new provider spelling must be reviewed here before mapping it.
const franchises = {
  ARI: "Arizona Cardinals", ATL: "Atlanta Falcons", BAL: "Baltimore Ravens", BUF: "Buffalo Bills",
  CAR: "Carolina Panthers", CHI: "Chicago Bears", CIN: "Cincinnati Bengals", CLE: "Cleveland Browns",
  DAL: "Dallas Cowboys", DEN: "Denver Broncos", DET: "Detroit Lions", GB: "Green Bay Packers",
  HOU: "Houston Texans", IND: "Indianapolis Colts", JAX: "Jacksonville Jaguars", KC: "Kansas City Chiefs",
  LAC: "Los Angeles Chargers", LAR: "Los Angeles Rams", LV: "Las Vegas Raiders", MIA: "Miami Dolphins",
  MIN: "Minnesota Vikings", NE: "New England Patriots", NO: "New Orleans Saints", NYG: "New York Giants",
  NYJ: "New York Jets", PHI: "Philadelphia Eagles", PIT: "Pittsburgh Steelers", SEA: "Seattle Seahawks",
  SF: "San Francisco 49ers", TB: "Tampa Bay Buccaneers", TEN: "Tennessee Titans", WAS: "Washington Commanders"
} as const;
export type NflTeamId = keyof typeof franchises;
const isTeam = (id: string): id is NflTeamId => Object.hasOwn(franchises, id);
export const nflTeamId = z.custom<NflTeamId>(value => typeof value === "string" && isTeam(value), "Unknown NFL team ID");
export const nflTeamName = (id: NflTeamId) => franchises[id];
export function nflTeamByName(name: string): NflTeamId {
  const id = Object.keys(franchises).find(id => isTeam(id) && franchises[id] === name);
  if (!id || !isTeam(id)) throw new Error(`Unknown NFL team: ${name}`);
  return id;
}
export const nflGameId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const nflWeekNumber = z.number().int().min(1).max(18);
export const nflScheduleStatus = z.enum(["scheduled", "postponed", "cancelled", "no_contest"]);
const timestamp = z.string().datetime().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
  "Use a canonical UTC kickoff with milliseconds");
const reviewText = z.string().trim().min(1).max(300).regex(/^[^\x00-\x1f\x7f]+$/);
const manifest = z.object({
  seasonYear: z.number().int().min(1920).max(9999),
  phase: z.literal("regular"),
  revision: z.number().int().positive().safe(),
  review: z.object({ reference: reviewText, reviewer: reviewText, reason: reviewText }).strict(),
  weeks: z.array(z.object({ week: nflWeekNumber, gameIds: z.array(nflGameId).min(1).max(16) }).strict()).length(18),
  games: z.array(z.object({
    id: nflGameId, week: nflWeekNumber, home: nflTeamId, away: nflTeamId, kickoff: timestamp.nullable(),
    status: nflScheduleStatus, providerEventId: nflGameId.nullable()
  }).strict()).length(272)
}).strict();

export type NflScheduleSource = "reviewed" | "replay";
export type NflScheduleImport = z.input<typeof manifest>;
type Review = NflScheduleImport["review"];
type ScheduleGameStatus = z.infer<typeof nflScheduleStatus>;
const syntheticId = (id: string) => /^(?:sim|local|synthetic)[-_]/i.test(id);
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function validateSchedule(input: unknown, source: NflScheduleSource) {
  const parsed = manifest.parse(input);
  const { seasonYear, phase, revision, review } = parsed;
  const weekSets = new Map<number, Set<string>>();
  const expectedIds = new Set<string>();
  for (const { week, gameIds } of parsed.weeks) {
    if (weekSets.has(week)) throw new Error(`Duplicate NFL schedule week ${week}`);
    weekSets.set(week, new Set(gameIds));
    for (const id of gameIds) {
      if (expectedIds.has(id)) throw new Error(`Duplicate NFL schedule game ${id} in reviewed weekly sets`);
      expectedIds.add(id);
    }
  }
  const ids = new Set<string>();
  const links = new Set<string>();
  const teamsByWeek = Array.from({ length: 18 }, () => new Set<string>());
  const teamKickoffs = new Set<string>();
  const starts = `${seasonYear}-09-01`;
  const ends = `${seasonYear + 1}-03-01`;
  const games = parsed.games.map(game => {
    const { id, week, home, away, kickoff, providerEventId } = game;
    if (ids.has(id)) throw new Error(`Duplicate NFL schedule game ${id}`);
    if (!weekSets.get(week)?.has(id)) throw new Error(`NFL schedule game ${id} not in reviewed Week ${week} set`);
    if (kickoff !== null && (kickoff < starts || kickoff >= ends)) throw new Error(`NFL schedule game ${id} kickoff outside season ${seasonYear}`);
    if (source === "reviewed" && (syntheticId(id) || (providerEventId !== null && syntheticId(providerEventId)))) {
      throw new Error(`Synthetic NFL schedule ID is not allowed in reviewed imports: ${id}`);
    }
    ids.add(id);
    if (providerEventId !== null) {
      if (links.has(providerEventId)) throw new Error(`Duplicate NFL provider mapping ${providerEventId}`);
      links.add(providerEventId);
    }
    for (const team of [home, away]) {
      if (teamsByWeek[week - 1].has(team)) throw new Error(`NFL team ${team} plays twice in Week ${week}`);
      teamsByWeek[week - 1].add(team);
      if (kickoff !== null && game.status === "scheduled") {
        const key = `${team}:${kickoff}`;
        if (teamKickoffs.has(key)) throw new Error(`NFL team ${team} has multiple scheduled games at ${kickoff}`);
        teamKickoffs.add(key);
      }
    }
    return { ...game, ...(providerEventId !== null && {
      providerHome: source === "replay" ? home : franchises[home],
      providerAway: source === "replay" ? away : franchises[away]
    }) };
  }).sort((a, b) => compareId(a.id, b.id));
  if (ids.size !== expectedIds.size) throw new Error("NFL schedule does not exactly match the reviewed weekly sets");
  for (const team of Object.keys(franchises)) {
    if (teamsByWeek.filter(teams => teams.has(team)).length !== 17) throw new Error(`NFL team ${team} needs 17 games and one bye`);
  }
  return { seasonYear, phase, revision, review, games };
}

const insert = `INSERT INTO nfl_schedule_revision (source, season_year, revision, published_at, reference, reviewer, reason, games_json)`;
const fields = ({ seasonYear, revision, review, games }: ReturnType<typeof validateSchedule>) =>
  [seasonYear, revision, review.reference, review.reviewer, review.reason, JSON.stringify(games)] as const;
const literal = (value: string | number) => typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;

/** Generates one audited publication statement for an operator; never connects to D1. */
export function prepareReviewedNflSchedule(input: unknown) {
  const calendar = validateSchedule(input, "reviewed");
  const [year, revision, ...values] = fields(calendar).map(literal);
  const sql = `${insert} VALUES ('reviewed', ${year}, ${revision}, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ${values.join(", ")});`;
  if (new TextEncoder().encode(sql).length > 100_000) throw new Error("NFL schedule publication exceeds D1's statement size limit");
  const report = {
    seasonYear: calendar.seasonYear, phase: calendar.phase, revision: calendar.revision, review: calendar.review,
    gameCount: calendar.games.length, teamCount: Object.keys(franchises).length,
    weeks: Array.from({ length: 18 }, (_, i) => {
      const week = i + 1;
      const games = calendar.games.filter(game => game.week === week);
      return {
        week, gameIds: games.map(game => game.id),
        byeTeamIds: Object.keys(franchises).filter(team => !games.some(game => game.home === team || game.away === team)),
        kickoffTbd: games.filter(game => game.kickoff === null).map(game => game.id),
        unmapped: games.filter(game => game.providerEventId === null).map(game => game.id)
      };
    })
  };
  return { sql, report };
}

/** Called only by loopback replay, using the persisted contest clock at the publication transaction. */
export async function importReplayNflSchedule(db: D1Database, input: unknown): Promise<{ published: boolean }> {
  const [year, revision, ...values] = fields(validateSchedule(input, "replay"));
  const result = await db.prepare(`${insert} VALUES ('replay', ?, ?, (SELECT cursor FROM odds_ingestion WHERE provider = ?), ?, ?, ?, ?)`)
    .bind(year, revision, NFL_REPLAY_CLOCK_KEY, ...values).run();
  return { published: result.meta.changes > 0 };
}

export type NflScheduleProviderEvidence = { state: "unmapped" } | { state: "missing" } | { state: "conflict" } | {
  state: "observed"; eventId: string; kickoff: string; status: z.infer<typeof providerStatus>; correctionVersion: string;
  observedAt: string; omittedAt: string | null; finalizedAt: string | null; hasScores: boolean;
};
export type PublishedNflGame = {
  id: string; home: NflTeamId; away: NflTeamId; kickoff: string | null; lockAt: string | null;
  status: ScheduleGameStatus; statusSince: string; statusSinceRevision: number; providerEventId: string | null; provider: NflScheduleProviderEvidence;
};
export type PublishedNflWeek = {
  source: NflScheduleSource; seasonYear: number; phase: "regular"; week: number; revision: number;
  publishedAt: string; review: Review; games: PublishedNflGame[];
};

type WeekRow = Omit<PublishedNflGame, "provider"> & Review & {
  week: number; revision: number; publishedAt: string; eventId: string | null; league: string | null; postseason: number | null;
  homeMatches: number | null; awayMatches: number | null; providerKickoff: string | null; providerStatus: string | null;
  correctionVersion: string | null; observedAt: string | null; omittedAt: string | null; finalizedAt: string | null;
  homeScore: string | null; awayScore: string | null;
};
const isRecordedScore = (score: string | null) => score !== null && /^\d+$/.test(score) && Number.isSafeInteger(Number(score));
function providerEvidence(row: WeekRow): NflScheduleProviderEvidence {
  if (!row.providerEventId) return { state: "unmapped" };
  const { eventId, providerKickoff, correctionVersion, observedAt, omittedAt, finalizedAt } = row;
  if (!eventId) return { state: "missing" };
  const status = providerStatus.safeParse(row.providerStatus);
  if (row.league !== "nfl" || row.postseason !== 0 || row.homeMatches !== 1 || row.awayMatches !== 1 || !status.success
    || !providerKickoff || providerKickoff !== row.kickoff || !correctionVersion || !observedAt) return { state: "conflict" };
  return { state: "observed", eventId, kickoff: providerKickoff, status: status.data, correctionVersion, observedAt, omittedAt, finalizedAt,
    hasScores: isRecordedScore(row.homeScore) && isRecordedScore(row.awayScore) };
}

/** Shared week publication for pools, not pool authority. Use contest time and the default reviewed source in production. */
export async function readPublishedNflWeek(db: D1Database, input: {
  seasonYear: number; week: number; now: Date; source?: NflScheduleSource; revision?: number;
}): Promise<PublishedNflWeek | null> {
  return (await readPublishedNflWeeks(db, { ...input, firstWeek: input.week, lastWeek: input.week }))[0] ?? null;
}

/** One D1 statement pins the same as-of schedule revision for all requested weeks. */
export async function readPublishedNflWeeks(db: D1Database, input: {
  seasonYear: number; firstWeek: number; lastWeek: number; now: Date; source?: NflScheduleSource; revision?: number;
}): Promise<PublishedNflWeek[]> {
  const { seasonYear, firstWeek, lastWeek, now, source = "reviewed", revision = null } = input;
  const at = now.toISOString();
  const { results } = await db.prepare(`WITH publication AS (
    SELECT * FROM nfl_schedule_revision WHERE source = ? AND season_year = ? AND published_at <= ? AND (? IS NULL OR revision = ?)
    ORDER BY revision DESC LIMIT 1
  ), week_games AS (
    SELECT g.*, 1 + COALESCE((SELECT MAX(previous.revision) FROM nfl_schedule_game_revision previous
      WHERE previous.source = g.source AND previous.season_year = g.season_year AND previous.revision < g.revision
        AND previous.game_id = g.game_id AND previous.status <> g.status), 0) AS status_since_revision
    FROM publication JOIN nfl_schedule_game_revision g USING (source, season_year, revision)
    WHERE g.week BETWEEN ? AND ?
  )
  SELECT r.revision, r.published_at AS publishedAt, r.reference, r.reviewer, r.reason,
    g.week, g.game_id AS id, g.home_team_id AS home, g.away_team_id AS away, g.kickoff, g.lock_at AS lockAt, g.status,
    h.published_at AS statusSince, g.status_since_revision AS statusSinceRevision,
    g.provider_event_id AS providerEventId, e.id AS eventId, e.league, e.postseason, e.status AS providerStatus,
    g.provider_home = e.home_team AS homeMatches, g.provider_away = e.away_team AS awayMatches,
    strftime('%Y-%m-%dT%H:%M:%fZ', e.starts_at) AS providerKickoff, e.correction_version AS correctionVersion, e.last_polled_at AS observedAt,
    e.omitted_at AS omittedAt, e.finalized_at AS finalizedAt, e.home_score AS homeScore, e.away_score AS awayScore
  FROM publication r JOIN week_games g USING (source, season_year, revision)
  JOIN nfl_schedule_revision h ON h.source = g.source AND h.season_year = g.season_year AND h.revision = g.status_since_revision
  LEFT JOIN sports_event e ON e.provider_event_id = g.provider_event_id AND e.last_polled_at <= ? AND (e.finalized_at IS NULL OR e.finalized_at <= ?)
  ORDER BY g.week, g.kickoff, g.game_id`).bind(source, seasonYear, at, revision, revision, firstWeek, lastWeek, at, at).all<WeekRow>();
  const weeks = new Map<number, PublishedNflWeek>();
  for (const row of results) {
    let week = weeks.get(row.week);
    if (!week) {
      week = { source, seasonYear, phase: "regular", week: row.week, revision: row.revision, publishedAt: row.publishedAt,
        review: { reference: row.reference, reviewer: row.reviewer, reason: row.reason }, games: [] };
      weeks.set(row.week, week);
    }
    const { id, home, away, kickoff, lockAt, status, statusSince, statusSinceRevision, providerEventId } = row;
    week.games.push({ id, home, away, kickoff, lockAt, status, statusSince, statusSinceRevision, providerEventId, provider: providerEvidence(row) });
  }
  return [...weeks.values()];
}
