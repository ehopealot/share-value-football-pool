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
