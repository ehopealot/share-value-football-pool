type Row = Record<string, SqlStorageValue>;
const MAX_OUTBOX_ATTEMPTS = 5;
const first = (sql: SqlStorage, query: string): Row | undefined => [...sql.exec<Row>(query)][0];

type RetrySummary = { count: number; invalid: boolean; retryAt: string | null };
const summarize = (sql: SqlStorage, fromAndWhere: string, deadline: "next_attempt_at" | "next_check_at" = "next_attempt_at"): RetrySummary => {
  const row = first(sql, `SELECT COUNT(*) AS count, MIN(${deadline}) AS retry_at, SUM(CASE WHEN ${deadline} IS NULL OR julianday(${deadline}) IS NULL THEN 1 ELSE 0 END) AS invalid FROM ${fromAndWhere}`)!;
  const retry = row.retry_at === null ? null : Date.parse(String(row.retry_at));
  const retryAt = typeof retry === "number" && Number.isFinite(retry) ? new Date(retry).toISOString() : null;
  return {
    count: Number(row.count),
    invalid: Number(row.invalid ?? 0) > 0 || (row.retry_at !== null && retryAt === null),
    retryAt
  };
};

/** Fixed, bounded, query-only summary. It never reads wager/member/payload data. */
export function schedulingInspection(sql: SqlStorage) {
  const reconciliation = summarize(sql, "event_reconciliation WHERE phase<>'complete'");
  const discovery = summarize(sql, "season_super_bowl_reconciliation r JOIN season s ON s.id=r.season_id AND s.state='active' LEFT JOIN season_super_bowl sb ON sb.season_id=r.season_id WHERE sb.season_id IS NULL");
  const survivor = summarize(sql, `survivor_season WHERE season_id = (
    SELECT l.season_id FROM survivor_season l JOIN season s ON s.id=l.season_id
    WHERE s.state IN ('active','closed') ORDER BY s.state='active' DESC, s.nfl_season_year DESC LIMIT 1
  )`, "next_check_at");
  const pendingOutbox = summarize(sql, `outbox WHERE delivered_at IS NULL AND attempts < ${MAX_OUTBOX_ATTEMPTS}`);
  const exhausted = [...sql.exec<{ category: string }>(`
    SELECT CASE WHEN last_error LIKE 'INVALID_OUTBOX%' THEN 'invalid_delivery' ELSE 'delivery_failed' END AS category
    FROM outbox WHERE delivered_at IS NULL AND attempts >= ${MAX_OUTBOX_ATTEMPTS}
    GROUP BY category LIMIT 2
  `)];
  const exhaustedCount = first(sql, `SELECT COUNT(*) AS count FROM outbox WHERE delivered_at IS NULL AND attempts >= ${MAX_OUTBOX_ATTEMPTS}`)!;
  return {
    initialized: first(sql, "SELECT id FROM pool LIMIT 1") !== undefined,
    corrupt: reconciliation.invalid || discovery.invalid || survivor.invalid || pendingOutbox.invalid,
    reconciliationRetryAt: [reconciliation.retryAt, survivor.retryAt].filter(Boolean).sort()[0] ?? null,
    discoveryRetryAt: discovery.retryAt,
    outboxRetryAt: pendingOutbox.retryAt,
    pendingReconciliationCount: reconciliation.count + discovery.count + survivor.count,
    pendingOutboxCount: pendingOutbox.count,
    exhaustedOutboxCount: Number(exhaustedCount.count),
    exhaustedOutboxCategories: exhausted.map((row) => row.category).sort()
  };
}

/** Clock deadlines are independent of pick count, odds offers, and page traffic. */
export function nextSurvivorDeadline(sql: SqlStorage, seasonId: string, now: string): number {
  const next = sql.exec<{ at: string }>(`
    SELECT MIN(at) AS at FROM (
      SELECT l.next_check_at AS at FROM survivor_season l WHERE l.season_id=?
      UNION ALL SELECT g.lock_at FROM survivor_game g JOIN survivor_season l USING (season_id) JOIN season s ON s.id=l.season_id
        WHERE g.season_id=? AND s.state='active' AND g.week<=l.current_week+1 AND g.prelock_cancel=0 AND g.lock_at>?
      UNION ALL SELECT g.kickoff FROM survivor_game g JOIN survivor_season l USING (season_id) JOIN season s ON s.id=l.season_id
        WHERE g.season_id=? AND s.state='active' AND g.week<=l.current_week+1 AND g.prelock_cancel=0 AND g.kickoff>?
    )`, seasonId, seasonId, now, seasonId, now).one();
  return Date.parse(next.at);
}
