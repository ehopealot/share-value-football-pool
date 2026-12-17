import { ReadSurvivorSeason, ReadSurvivorWeek, SurvivorAuditExport } from "../contracts/survivor";
import { nflTeamName } from "../odds/nfl-schedule";
import { survivorPickLocked } from "../domain/survivor";
import { survivorGameAvailable, type SurvivorEntry, type SurvivorGame, type SurvivorHold, type SurvivorPick, type SurvivorResultRow, type SurvivorWeek } from "./pick-commands";
import { effectiveLegOdds } from "../domain/parlay";
import { weekStartOf } from "../domain/betting-week";
import { ReadSurvivorPoolView } from "../contracts/http";

type Row = Record<string, SqlStorageValue>;
const first = (sql: SqlStorage, query: string, ...params: SqlStorageValue[]) => sql.exec<Row>(query, ...params).toArray()[0];

export function poolMemberDirectory(sql: SqlStorage, actorId: string, role: string) {
  const latestBoardActivity = first(sql, "SELECT activity_at FROM message_board_entry WHERE parent_post_id IS NULL ORDER BY activity_at DESC, id DESC LIMIT 1");
  const boardRead = first(sql, "SELECT last_read_at FROM message_board_read WHERE member_id = ?", actorId);
  const hasUnreadBoard = latestBoardActivity?.activity_at != null && (boardRead?.last_read_at == null || String(latestBoardActivity.activity_at) > String(boardRead.last_read_at));
  return {
    currentMember: { memberId: actorId, role, hasUnreadBoard },
    members: [...sql.exec<Row>("SELECT user_id, display_name, role, status FROM member ORDER BY joined_at, user_id")].map((member) => ({ memberId: String(member.user_id), displayName: String(member.display_name), role: String(member.role), status: String(member.status) }))
  };
}

export function shapeSurvivorPool(sql: SqlStorage, actorId: string, role: string, commandVersion: string): ReadSurvivorPoolView {
  const pool = sql.exec<Row>("SELECT id, slug, name, commissioner_id, signups_open, commissioner_notice, commissioner_rules, pool_type FROM pool LIMIT 1").one();
  const seasons = [...sql.exec<Row>("SELECT id, label, state, ruleset_version, nfl_season_year, created_at, opened_at, closed_at, close_reason FROM season ORDER BY closed_at DESC, id ASC")].map(row => ({
    id: row.id, label: row.label, state: row.state, rulesetVersion: row.ruleset_version, nflSeasonYear: row.nfl_season_year, createdAt: row.created_at,
    openedAt: row.opened_at, closedAt: row.closed_at, ...(row.state === "closed" ? { closeReason: row.close_reason } : {})
  }));
  return ReadSurvivorPoolView.parse({
    commandVersion,
    pool: { poolId: pool.id, slug: pool.slug, name: pool.name, commissionerId: pool.commissioner_id, signupsOpen: Boolean(pool.signups_open), commissionerNotice: pool.commissioner_notice, commissionerRules: pool.commissioner_rules, poolType: pool.pool_type },
    activeSeason: seasons.find(season => season.state === "active") ?? null,
    nextDraftSeason: seasons.find(season => season.state === "draft") ?? null,
    closedSeasons: seasons.filter(season => season.state === "closed"),
    ...poolMemberDirectory(sql, actorId, role)
  });
}

const isSafeNonnegativeScore = (value: SqlStorageValue): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Removes undefined branches recursively so redacted JSON cannot retain a hidden nested field. */
export function redactRecursively(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactRecursively);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => nested === undefined ? [] : [[key, redactRecursively(nested)]]));
  return value;
}

type LegRevealPolicy = "owner-or-started" | "started-only";

/** Commissioner status is deliberately irrelevant: only a ticket owner sees an unstarted selection. */
export function shapeWagers(sql: SqlStorage, viewerId: string, now = new Date(), ownerOnly = false, seasonId?: string, exposeStartedTerms = false): { wagers: unknown[] } {
  return shapeWagersWithPolicy(sql, viewerId, now, ownerOnly, seasonId, "owner-or-started", exposeStartedTerms);
}

/** Activity gives non-owners the number, but never the terms, of legs still protected by kickoff privacy. */
export function shapeActivityWagers(sql: SqlStorage, viewerId: string, now = new Date()): { wagers: unknown[] } {
  return shapeWagersWithPolicy(sql, viewerId, now, false, undefined, "owner-or-started", true, true);
}

/** Member exports keep owner financial fields but reveal every ticket's legs only as each leg starts. */
export function shapeAuditExportWagers(sql: SqlStorage, requesterId: string, now = new Date()): { wagers: unknown[] } {
  return shapeWagersWithPolicy(sql, requesterId, now, false, undefined, "started-only");
}

function shapeWagersWithPolicy(sql: SqlStorage, viewerId: string, now: Date, ownerOnly: boolean, seasonId: string | undefined, legRevealPolicy: LegRevealPolicy, exposeStartedTerms = false, includeHiddenLegCount = false): { wagers: unknown[] } {
  // Only the ownerOnly branch powers My Wagers and excludes every other member's ticket.
  const conditions = [ownerOnly ? "owner_id = ?" : undefined, seasonId ? "season_id = ?" : undefined].filter((condition): condition is string => Boolean(condition));
  const query = `SELECT wager.id, wager.season_id, wager.owner_id, member.display_name AS owner_display_name, wager.type, wager.risk_micros, wager.accepted_odds, wager.status, wager.ruleset_version, wager.confirmed_at, (SELECT MIN(event_starts_at) FROM wager_leg WHERE wager_id = wager.id) AS activity_week_start FROM wager JOIN member ON member.user_id = wager.owner_id${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY wager.confirmed_at, wager.rowid`;
  const tickets = [...sql.exec<Row>(query, ...(ownerOnly ? [viewerId] : []), ...(seasonId ? [seasonId] : []))];
  const wagers = Array.from(withWagerDetails(sql, tickets), ({ wager, legs, settlement }) => {
    const ownsTicket = String(wager.owner_id) === viewerId;
    // Price from the entire accepted composition, before privacy filtering or settlement.
    const pricingLegs = legs.map((leg) => ({ eventId: String(leg.event_id), market: String(leg.market) as "spread" | "total" | "moneyline", originalOdds: Number(leg.original_odds) }));
    const revealed = legs
      .filter((leg) => (ownsTicket && legRevealPolicy === "owner-or-started") || new Date(String(leg.event_starts_at)).getTime() <= now.getTime())
      .map((leg) => {
        const grade = leg.grade === null ? undefined : String(leg.grade);
        const scores = grade !== undefined && isSafeNonnegativeScore(leg.home_score) && isSafeNonnegativeScore(leg.away_score) ? { homeScore: leg.home_score, awayScore: leg.away_score } : {};
        return { eventId: String(leg.event_id), league: String(leg.league), canonicalBook: String(leg.canonical_book), retrievedAt: String(leg.retrieved_at), policyVersion: String(leg.policy_version), offerVersion: String(leg.offer_version), market: String(leg.market), selection: String(leg.selection), originalLine: leg.original_line === null ? undefined : String(leg.original_line), originalOdds: Number(leg.original_odds), ...(wager.type === "straight" ? { placementOdds: 100 } : wager.type === "parlay" ? { placementOdds: effectiveLegOdds({ eventId: String(leg.event_id), market: String(leg.market) as "spread" | "total" | "moneyline", originalOdds: Number(leg.original_odds) }, pricingLegs) } : {}), teaserAdjustment: leg.teaser_adjustment === null ? undefined : String(leg.teaser_adjustment), adjustedLine: leg.adjusted_line === null ? undefined : String(leg.adjusted_line), eventStartsAt: String(leg.event_starts_at), ...(leg.home_team === null ? {} : { homeTeam: String(leg.home_team), awayTeam: String(leg.away_team) }), grade, resultVersion: leg.result_version === null ? undefined : String(leg.result_version), ...scores };
      });
    const hiddenLegCount = includeHiddenLegCount && !ownsTicket ? legs.length - revealed.length : 0;
    const performanceMicros = settlement?.outcome === "won" ? settlement.profitMicros : settlement?.outcome === "lost" ? (-BigInt(String(wager.risk_micros))).toString() : "0";
    const termsAreVisible = ownsTicket || (exposeStartedTerms && (revealed.length > 0 || settlement !== undefined));
    return redactRecursively({ wagerId: String(wager.id), seasonId: String(wager.season_id), memberId: String(wager.owner_id), memberDisplayName: String(wager.owner_display_name), type: String(wager.type), status: String(wager.status), confirmedAt: String(wager.confirmed_at), weekStart: weekStartOf(new Date(String(wager.activity_week_start))).toISOString(), performanceMicros, ...(termsAreVisible ? { riskMicros: String(wager.risk_micros), acceptedOdds: Number(wager.accepted_odds) } : {}), ...(ownsTicket ? { rulesetVersion: String(wager.ruleset_version), ...(settlement ?? {}) } : {}), ...(revealed.length ? { legs: revealed } : {}), ...(hiddenLegCount > 0 ? { hiddenLegCount } : {}) });
  });
  return { wagers };
}

// Bound SQL parameters and temporary leg storage while preserving the ticket query's order and scope.
function* withWagerDetails(sql: SqlStorage, tickets: Row[]) {
  const batchSize = 100;
  for (let start = 0; start < tickets.length; start += batchSize) {
    const batch = tickets.slice(start, start + batchSize);
    const ids = batch.map(ticket => ticket.id);
    const params = ids.map(() => "?").join(",");
    const legsByTicket = new Map<SqlStorageValue, Row[]>();
    for (const leg of sql.exec<Row>(`SELECT wager_id, event_id, league, canonical_book, retrieved_at, policy_version, offer_version, market, selection, original_line, original_odds, teaser_adjustment, adjusted_line, event_starts_at, wager_leg_snapshot.home_team, wager_leg_snapshot.away_team, grade, result_version, home_score, away_score FROM wager_leg LEFT JOIN wager_leg_snapshot ON wager_leg_snapshot.wager_leg_id = wager_leg.id WHERE wager_id IN (${params}) ORDER BY wager_id, wager_leg.id`, ...ids)) {
      const legs = legsByTicket.get(leg.wager_id);
      if (legs) legs.push(leg); else legsByTicket.set(leg.wager_id, [leg]);
    }
    const settlements = new Map<SqlStorageValue, Row>();
    for (const row of sql.exec<Row>(`SELECT s.wager_id, s.outcome, s.return_micros, s.profit_micros, s.settled_odds, s.created_at FROM settlement s WHERE s.wager_id IN (${params}) AND s.outcome <> 'reversal' AND NOT EXISTS (SELECT 1 FROM settlement reversal WHERE reversal.reversal_of = s.id) ORDER BY s.wager_id, s.created_at DESC`, ...ids)) {
      if (!settlements.has(row.wager_id)) settlements.set(row.wager_id, row);
    }
    for (const wager of batch) yield { wager, legs: legsByTicket.get(wager.id) ?? [], settlement: shapeSettlement(settlements.get(wager.id)) };
  }
}

function shapeSettlement(row: Row | undefined) {
  // Settlement rows keep the internal win/loss/refund vocabulary; member reads publish won/lost/refunded.
  const outcome = { win: "won", loss: "lost", refund: "refunded" }[String(row?.outcome)] as "won" | "lost" | "refunded";
  return row ? { outcome, returnMicros: String(row.return_micros), profitMicros: String(row.profit_micros), settledOdds: row.settled_odds === null ? null : Number(row.settled_odds), settledAt: String(row.created_at) } : undefined;
}

const resultEvidence = (row: SurvivorResultRow | undefined) => row ? {
  // Commissioner result versions contain the private idempotency key in storage.
  id: row.id, version: row.source === "commissioner" ? `commissioner:${row.id}` : row.version, source: row.source, observedAt: row.observed_at,
  result: { status: row.status, homeScore: row.home_score, awayScore: row.away_score }
} : null;

function survivorSeasonRead(sql: SqlStorage, seasonId: string, commandVersion: string) {
  const season = first(sql, "SELECT s.state, l.current_week, l.frozen_at FROM season s LEFT JOIN survivor_season l ON l.season_id=s.id WHERE id=?", seasonId);
  if (!season) throw new Error("SEASON_NOT_FOUND");
  const entries = sql.exec<SurvivorEntry & { display_name: string }>(`SELECT e.*, m.display_name FROM survivor_entry e JOIN member m ON m.user_id=e.member_id
    WHERE season_id=? ORDER BY winner DESC, eliminated_week IS NULL DESC, eliminated_week DESC, member_id`, seasonId).toArray();
  const results = new Map(sql.exec<SurvivorResultRow>(`SELECT * FROM survivor_result r WHERE r.season_id=? AND
    (r.id IN (SELECT result_id FROM survivor_game WHERE season_id=?) OR r.id IN (SELECT evidence_id FROM survivor_hold WHERE season_id=?) OR r.id IN (SELECT prior_result_id FROM survivor_hold WHERE season_id=?))`, seasonId, seasonId, seasonId, seasonId).toArray().map(row => [row.id, row]));
  const holds = sql.exec<SurvivorHold>("SELECT * FROM survivor_hold WHERE season_id=? ORDER BY id", seasonId).toArray();
  const weeks = sql.exec<SurvivorWeek>("SELECT * FROM survivor_week WHERE season_id=? ORDER BY week", seasonId).toArray();
  let rank = 1;
  const standings = entries.map((entry, i) => {
    const last = entries[i - 1];
    if (last && (entry.winner !== last.winner || entry.eliminated_week !== last.eliminated_week) && !entry.winner) rank = i + 1;
    return { memberId: entry.member_id, displayName: entry.display_name, status: entry.winner ? "winner" : entry.elimination ? "eliminated" : "alive",
      rank: season.state === "closed" ? rank : null, eliminatedWeek: entry.eliminated_week, elimination: entry.elimination };
  });
  return { weeks, holds, results, entryIds: new Set(entries.map(entry => entry.member_id)),
    summary: { commandVersion, seasonId, state: season.state, currentWeek: season.current_week, rosterFrozenAt: season.frozen_at,
      weeks: weeks.map(week => ({ week: week.week, openedAt: week.opened_at, settledAt: week.settled_at })), standings,
      activeCount: entries.filter(entry => entry.elimination === null).length,
      holds: holds.map(hold => ({ id: hold.id, week: hold.week, kind: hold.kind, gameId: hold.game_id,
        ...(hold.schedule_revision === null ? {} : { scheduleRevision: hold.schedule_revision }),
        proposedResult: resultEvidence(hold.evidence_id === null ? undefined : results.get(hold.evidence_id)),
        priorResult: resultEvidence(results.get(hold.prior_result_id ?? -1)), createdAt: hold.created_at,
        resolvedAt: hold.resolved_at, actorId: hold.actor_id, disposition: hold.disposition, reason: hold.reason })) } };
}

export function shapeSurvivorSeason(sql: SqlStorage, seasonId: string, commandVersion: string) {
  return ReadSurvivorSeason.parse(survivorSeasonRead(sql, seasonId, commandVersion).summary);
}

// Shared by week/archive picks and exported grade evidence. A reached lock alone does not reveal a pick.
const survivorRevealedPick = "e.member_id IS NOT NULL AND w.opened_at IS NOT NULL AND g.prelock_cancel=0 AND g.revealed_at<=?";

function shapeSurvivorSlate(sql: SqlStorage, seasonId: string, week: number, read: ReturnType<typeof survivorSeasonRead>, now: string, viewer?: string) {
  const round = read.weeks.find(row => row.week === week);
  if (!round) throw new Error("SURVIVOR_WEEK_NOT_AVAILABLE");
  const games = sql.exec<SurvivorGame>("SELECT * FROM survivor_game WHERE season_id=? AND week=? ORDER BY kickoff, game_id", seasonId, week).toArray();
  const byId = new Map(games.map(game => [game.game_id, game]));
  const open = read.summary.state === "active" && read.summary.currentWeek === week && round.opened_at !== null && round.settled_at === null && !read.holds.some(hold => hold.resolved_at === null);
  const picks = sql.exec<SurvivorPick & { grade: string | null; revealed: number }>(`SELECT p.*, a.grade, CASE WHEN ${survivorRevealedPick} THEN 1 ELSE 0 END AS revealed
    FROM survivor_pick p JOIN survivor_week w ON w.season_id=p.season_id AND w.week=p.week
    JOIN survivor_game g ON g.season_id=p.season_id AND g.game_id=p.game_id
    LEFT JOIN survivor_entry e ON e.season_id=p.season_id AND e.member_id=p.member_id
    LEFT JOIN survivor_grade a ON a.season_id=p.season_id AND a.week=p.week AND a.member_id=p.member_id
    WHERE p.season_id=? AND p.week=? AND (p.member_id=? OR (${survivorRevealedPick})) ORDER BY p.member_id`, now, seasonId, week, viewer ?? null, now).toArray();
  const visible = (pick: SurvivorPick & { grade: string | null }) => ({ memberId: pick.member_id, gameId: pick.game_id, teamId: pick.team_id, savedAt: pick.saved_at,
    grade: pick.grade === "miss" || pick.grade === "excused" ? null : pick.grade });
  const owned = picks.find(pick => pick.member_id === viewer);
  const ownGame = owned ? byId.get(owned.game_id) : undefined;
  const available = (game: SurvivorGame) => open && survivorGameAvailable(game, now);
  return { open, owned: owned && ownGame ? { ...visible(owned), revision: owned.revision, editable: open && ownGame.revealed_at === null && (Boolean(ownGame.prelock_cancel) || (ownGame.status === "postponed" && ownGame.lock_at === null) || (ownGame.provider_block === null && !survivorPickLocked(ownGame.lock_at, now))), needsReplacement: Boolean(ownGame.prelock_cancel) } : null,
    slate: { week, openedAt: round.opened_at, settledAt: round.settled_at, missedAt: round.missed_at, missesWaived: Boolean(round.waived),
      scheduleRevision: games[0]?.revision ?? null, nextLockAt: games.filter(available).flatMap(game => game.lock_at ?? []).sort()[0] ?? null,
      games: games.map(game => ({ gameId: game.game_id, homeTeamId: game.home_team, awayTeamId: game.away_team, homeTeamName: nflTeamName(game.home_team), awayTeamName: nflTeamName(game.away_team),
        kickoff: game.kickoff, lockAt: game.lock_at, status: game.status, available: available(game), result: resultEvidence(read.results.get(game.result_id ?? -1)) })),
      picks: picks.filter(pick => pick.revealed).map(visible),
      withoutPick: sql.exec<{ member_id: string; grade: string }>("SELECT member_id, grade FROM survivor_grade WHERE season_id=? AND week=? AND grade IN ('miss','excused') ORDER BY member_id", seasonId, week).toArray().map(row => ({ memberId: row.member_id, grade: row.grade })) } };
}

export function shapeSurvivorWeek(sql: SqlStorage, seasonId: string, week: number, actorId: string, commandVersion: string, now: string) {
  const read = survivorSeasonRead(sql, seasonId, commandVersion);
  const { slate, open, owned } = shapeSurvivorSlate(sql, seasonId, week, read, now, actorId);
  const standing = read.summary.standings.find(row => row.memberId === actorId);
  const eligible = read.entryIds.has(actorId) || (read.summary.state === "active" && read.summary.rosterFrozenAt === null);
  const usedTeamIds = sql.exec<{ team_id: string }>("SELECT team_id FROM survivor_grade WHERE season_id=? AND member_id=? AND grade IN ('win','loss','tie') ORDER BY week", seasonId, actorId).toArray().map(row => row.team_id);
  const canSubmit = open && eligible && !standing?.elimination && (owned?.editable ?? true) && slate.games.some(game => game.available && (!usedTeamIds.includes(game.homeTeamId) || !usedTeamIds.includes(game.awayTeamId)));
  return ReadSurvivorWeek.parse({ ...read.summary, asOf: now, timeZone: "America/Los_Angeles", slate, viewer: { eligible, canSubmit, usedTeamIds, pick: owned } });
}

export function shapeSurvivorExport(sql: SqlStorage, seasonId: string, commandVersion: string, now: string) {
  const read = survivorSeasonRead(sql, seasonId, commandVersion);
  const slates = read.weeks.map(({ week }) => shapeSurvivorSlate(sql, seasonId, week, read, now).slate);
  const results = sql.exec<SurvivorResultRow>("SELECT * FROM survivor_result WHERE season_id=? ORDER BY id", seasonId).toArray().map(row => ({ gameId: row.game_id, evidence: resultEvidence(row) }));
  const gradeHistory = sql.exec(`SELECT h.week, h.member_id AS memberId, h.grade, h.game_id AS gameId, h.team_id AS teamId,
    h.result_id AS resultId, h.graded_at AS gradedAt FROM survivor_grade_history h JOIN survivor_week w USING (season_id, week)
    JOIN survivor_entry e ON e.season_id=h.season_id AND e.member_id=h.member_id
    LEFT JOIN survivor_game g ON g.season_id=h.season_id AND g.game_id=h.game_id
    WHERE h.season_id=? AND h.grade IS NOT NULL AND w.opened_at IS NOT NULL AND (h.game_id IS NULL OR (${survivorRevealedPick})) ORDER BY h.id`, seasonId, now).toArray();
  const annotations = sql.exec<{ authorDisplayName: string; text: string; createdAt: string }>(`SELECT m.display_name AS authorDisplayName, a.text, a.created_at AS createdAt
    FROM season_annotation a JOIN member m ON m.user_id=a.actor_id WHERE a.season_id=? ORDER BY a.created_at, a.rowid`, seasonId).toArray();
  return SurvivorAuditExport.parse({ ...read.summary, format: "survivor-audit-v1", asOf: now, slates, results, gradeHistory, annotations });
}
