import { z } from "zod";
import { nflGameId, nflTeamByName, nflTeamId, nflWeekNumber, prepareReviewedNflSchedule, type NflScheduleImport } from "../src/odds/nfl-schedule";

export const nflWeekUrl = (year: number, week: number) => `https://www.nfl.com/schedules/${year}/by-week/week-${week}`;
export const nflverseUrl = "https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv";
const team = z.object({ fullName: z.string() });
const weeklyQuery = "useFetchFootballWeeklyGameDetails";
type Matchup = { id: string; week: number; home: string; away: string; kickoff: string | null };

/** Read JSON from the public schedule page, never execute page scripts. Ignore the unrelated current-week score strip. */
export function parseOfficialWeek(html: string, year: number, week: number): Matchup[] {
  const stream = Array.from(html.matchAll(/self\.__next_f\.push\(\[1,(".*?")\]\)/g), m => JSON.parse(m[1]) as string).join("");
  const queries = stream.split("\n").filter(line => line.includes(`"${weeklyQuery}"`)).flatMap(line => {
    const block = JSON.parse(line.slice(line.indexOf(":") + 1));
    return z.array(z.object({ queryKey: z.array(z.unknown()), state: z.object({ data: z.unknown() }) })).parse(block[3]?.state?.queries);
  }).filter(q => q.queryKey[0] === weeklyQuery);
  if (queries.length !== 1) throw new Error(`Week ${week}: missing or ambiguous NFL.com schedule`);
  z.object({ season: z.literal(String(year)), seasonType: z.literal("REG"), week: z.literal(week) }).parse(queries[0].queryKey[1]);
  const rows = z.array(z.object({
    id: nflGameId, season: z.literal(year), seasonType: z.literal("REG"), weekType: z.literal("REG"), week: z.literal(week),
    homeTeam: team, awayTeam: team, time: z.string().datetime().nullable(), status: z.literal("SCHEDULED")
  })).min(1).max(16).parse(queries[0].state.data);
  return rows.map(row => ({ id: row.id, week, home: nflTeamByName(row.homeTeam.fullName), away: nflTeamByName(row.awayTeam.fullName),
    kickoff: row.time === null ? null : new Date(row.time).toISOString() }));
}

/** nflverse game_id encodes season, week, away and home. Never take kickoff placeholders from the secondary source. */
export function verifySchedule(year: number, games: Matchup[], csv: string): NflScheduleImport {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (!header.startsWith("game_id,season,game_type,week,")) throw new Error("Unknown nflverse CSV format");
  const ids = new Map(games.map(g => [`${g.week}:${g.away}:${g.home}`, g.id]));
  const weeks = Array.from({ length: 18 }, (_, i) => ({ week: i + 1, gameIds: [] as string[] }));
  const code = (id: string) => nflTeamId.parse(id === "LA" ? "LAR" : id);
  // Only the four unquoted ID/number fields are needed. Don't parse names or other free-text CSV columns.
  for (const line of lines) {
    const [key, season, phase, week] = line.split(",", 4);
    if (season !== String(year) || phase !== "REG") continue;
    const match = /^(\d{4})_(\d{2})_([A-Z]{2,3})_([A-Z]{2,3})$/.exec(key);
    if (!match || match[1] !== season || Number(match[2]) !== Number(week) || !weeks[Number(week) - 1]) throw new Error(`Invalid nflverse game ${key}`);
    const pair = `${Number(week)}:${code(match[3])}:${code(match[4])}`;
    const id = ids.get(pair);
    if (!id) throw new Error(`Week ${week}: unmatched or duplicate nflverse matchup ${key}`);
    weeks[Number(week) - 1].gameIds.push(id);
    ids.delete(pair);
  }
  if (ids.size) throw new Error(`NFL.com matchups missing from nflverse: ${[...ids.keys()].join(", ")}`);
  const review = { reference: `${nflWeekUrl(year, 1)} through week-18; ${nflverseUrl}`, reviewer: "", reason: "" };
  const draft = { seasonYear: year, phase: "regular" as const, revision: 1, review, weeks,
    games: games.map(g => ({ ...g, home: nflTeamId.parse(g.home), away: nflTeamId.parse(g.away), status: "scheduled" as const, providerEventId: null })) };
  return validateDraft(draft);
}

/** Use the last reviewed weekly sets as the independent matchup check, not the live status of past games. */
export async function refreshWeek(prior: NflScheduleImport, week: number, download: (url: string) => Promise<string>): Promise<NflScheduleImport> {
  nflWeekNumber.parse(week);
  prepareReviewedNflSchedule(prior);
  const url = nflWeekUrl(prior.seasonYear, week);
  const rows = parseOfficialWeek(await download(url), prior.seasonYear, week);
  const current = new Map(rows.map(row => [row.id, row]));
  if (current.size !== rows.length || rows.length !== prior.games.filter(g => g.week === week).length) {
    throw new Error(`Week ${week}: incomplete or duplicate official slate`);
  }
  let changed = false;
  const games = prior.games.map(game => {
    if (game.week !== week) return game;
    const row = current.get(game.id);
    if (!row || row.home !== game.home || row.away !== game.away) throw new Error(`Week ${week}: official matchup changed for ${game.id}`);
    if (game.status !== "scheduled" || game.kickoff !== null || row.kickoff === null) return game;
    changed = true;
    return { ...game, kickoff: row.kickoff };
  });
  if (!changed) throw new Error(`Week ${week}: no new TBD kickoffs announced`);
  return validateDraft({ ...prior, games, revision: prior.revision + 1, review: { reference: url, reviewer: "", reason: "" } });
}

function validateDraft(draft: NflScheduleImport) {
  // Apply the exact same whole-season checks as publication, but leave the actual draft unsigned.
  prepareReviewedNflSchedule({ ...draft, review: { ...draft.review, reviewer: "validation only", reason: "unpublished draft" } });
  return draft;
}
