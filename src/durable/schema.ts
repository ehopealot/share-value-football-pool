import { SHARE_POOL_RULESET_ID } from "../domain/teaser-table";
import { seasonClosureReminderDdl } from "./season-closure-reminder";

/** PoolDO-local authority schema. Accounting amounts are canonical integer TEXT, never REAL. */
const poolTypeColumn = "pool_type TEXT NOT NULL DEFAULT 'share' CHECK(pool_type IN ('share','survivor'))";
const nflSeasonYearColumn = "nfl_season_year INTEGER CHECK(nfl_season_year IS NULL OR (typeof(nfl_season_year) = 'integer' AND nfl_season_year BETWEEN 1920 AND 9999))";
export const poolTableDdl = `CREATE TABLE IF NOT EXISTS pool (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, commissioner_id TEXT NOT NULL, password_hash TEXT NOT NULL, password_version INTEGER NOT NULL, signups_open INTEGER NOT NULL, max_side_bet_micros TEXT NOT NULL DEFAULT '800000000', commissioner_notice TEXT CHECK(commissioner_notice IS NULL OR length(trim(commissioner_notice)) BETWEEN 1 AND 500), active_season_id TEXT, command_version TEXT NOT NULL, ${poolTypeColumn})`;
export const survivorTableNames = [
  "survivor_season", "survivor_week", "survivor_schedule_snapshot", "survivor_game", "survivor_entry",
  "survivor_pick", "survivor_pick_revision", "survivor_result", "survivor_grade", "survivor_grade_history",
  "survivor_hold", "survivor_excused", "survivor_cutoff_miss"
] as const;

const survivorProviderBlockColumn = "provider_block TEXT CHECK(provider_block IN ('conflict','started'))";

const survivorSchema = [
  `CREATE TABLE IF NOT EXISTS survivor_season (season_id TEXT PRIMARY KEY, current_week INTEGER NOT NULL, frozen_at TEXT, next_check_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS survivor_week (season_id TEXT NOT NULL, week INTEGER NOT NULL, opened_at TEXT, settled_at TEXT, missed_at TEXT, miss_floor TEXT, waived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(season_id, week))`,
  `CREATE TABLE IF NOT EXISTS survivor_schedule_snapshot (season_id TEXT NOT NULL, week INTEGER NOT NULL, revision INTEGER NOT NULL, publication_json TEXT NOT NULL, PRIMARY KEY(season_id, week, revision))`,
  `CREATE TABLE IF NOT EXISTS survivor_game (season_id TEXT NOT NULL, game_id TEXT NOT NULL, week INTEGER NOT NULL, home_team TEXT NOT NULL, away_team TEXT NOT NULL, kickoff TEXT, lock_at TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL, provider_event_id TEXT, prelock_cancel INTEGER NOT NULL, revealed_at TEXT, result_id INTEGER, postponed_revision INTEGER, ${survivorProviderBlockColumn}, lock_eligible INTEGER CHECK(lock_eligible IN (0,1)), pick_available_lock_at TEXT, PRIMARY KEY(season_id, game_id))`,
  `CREATE INDEX IF NOT EXISTS survivor_game_week ON survivor_game(season_id, week, game_id)`,
  `CREATE TABLE IF NOT EXISTS survivor_entry (season_id TEXT NOT NULL, member_id TEXT NOT NULL, eliminated_week INTEGER, elimination TEXT, winner INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(season_id, member_id))`,
  `CREATE TABLE IF NOT EXISTS survivor_pick (season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, revision INTEGER NOT NULL, game_id TEXT NOT NULL, team_id TEXT NOT NULL, saved_at TEXT NOT NULL, PRIMARY KEY(season_id, week, member_id))`,
  `CREATE INDEX IF NOT EXISTS survivor_pick_game ON survivor_pick(season_id, game_id)`,
  `CREATE TABLE IF NOT EXISTS survivor_pick_revision (season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, revision INTEGER NOT NULL, game_id TEXT NOT NULL, team_id TEXT NOT NULL, saved_at TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE, PRIMARY KEY(season_id, week, member_id, revision))`,
  `CREATE TABLE IF NOT EXISTS survivor_result (id INTEGER PRIMARY KEY, season_id TEXT NOT NULL, game_id TEXT NOT NULL, version TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, home_score INTEGER, away_score INTEGER, observed_at TEXT NOT NULL, cancellation_effective_at TEXT, UNIQUE(season_id, game_id, version))`,
  `CREATE TABLE IF NOT EXISTS survivor_grade (season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, grade TEXT NOT NULL, game_id TEXT, team_id TEXT, pick_revision INTEGER, result_id INTEGER, PRIMARY KEY(season_id, week, member_id))`,
  `CREATE INDEX IF NOT EXISTS survivor_used_team ON survivor_grade(season_id, member_id, team_id, week) WHERE grade = 'win'`,
  `CREATE TABLE IF NOT EXISTS survivor_grade_history (id INTEGER PRIMARY KEY, season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, grade TEXT, game_id TEXT, team_id TEXT, pick_revision INTEGER, result_id INTEGER, graded_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS survivor_grade_history_week ON survivor_grade_history(season_id, week, member_id)`,
  `CREATE TABLE IF NOT EXISTS survivor_hold (id INTEGER PRIMARY KEY, season_id TEXT NOT NULL, week INTEGER NOT NULL, kind TEXT NOT NULL, evidence_id INTEGER, prior_result_id INTEGER, game_id TEXT, created_at TEXT NOT NULL, resolved_at TEXT, actor_id TEXT, disposition TEXT, reason TEXT, command_id TEXT, schedule_revision INTEGER)`,
  `CREATE INDEX IF NOT EXISTS survivor_hold_season ON survivor_hold(season_id, resolved_at, week)`,
  `CREATE TABLE IF NOT EXISTS survivor_excused (season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, command_id TEXT NOT NULL, PRIMARY KEY(season_id, week, member_id))`,
  `CREATE TABLE IF NOT EXISTS survivor_cutoff_miss (season_id TEXT NOT NULL, week INTEGER NOT NULL, member_id TEXT NOT NULL, cutoff_at TEXT NOT NULL, PRIMARY KEY(season_id, week, member_id, cutoff_at))`
] as const;

export const poolSchema = [
  poolTableDdl,
  `CREATE TABLE IF NOT EXISTS member (user_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('commissioner','member')), status TEXT NOT NULL CHECK(status IN ('active','suspended')), joined_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS message_board_entry (id TEXT PRIMARY KEY, parent_post_id TEXT, author_id TEXT NOT NULL, text TEXT NOT NULL CHECK(length(trim(text)) BETWEEN 1 AND 1000), created_at TEXT NOT NULL, activity_at TEXT NOT NULL, is_announcement INTEGER NOT NULL DEFAULT 0 CHECK(is_announcement IN (0, 1)))`,
  `CREATE TABLE IF NOT EXISTS message_board_read (member_id TEXT PRIMARY KEY, last_read_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS message_board_thread_activity_idx ON message_board_entry(parent_post_id, activity_at DESC, created_at ASC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS message_board_reply_order_idx ON message_board_entry(parent_post_id, created_at ASC, id ASC)`,
  `CREATE TABLE IF NOT EXISTS season (id TEXT PRIMARY KEY, label TEXT NOT NULL, ruleset_version TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('draft','active','closed')), created_at TEXT NOT NULL, opened_at TEXT, closed_at TEXT, close_reason TEXT, float_micros TEXT NOT NULL, notional_micros TEXT NOT NULL, default_mode TEXT, default_amount_micros TEXT, command_version TEXT NOT NULL, ${nflSeasonYearColumn})`,
  `CREATE TABLE IF NOT EXISTS share_account (season_id TEXT NOT NULL, member_id TEXT NOT NULL, available_micros TEXT NOT NULL, locked_micros TEXT NOT NULL, row_version TEXT NOT NULL, PRIMARY KEY(season_id, member_id))`,
  `CREATE TABLE IF NOT EXISTS share_order (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, member_id TEXT NOT NULL, actor_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('shares','value')), requested_micros TEXT NOT NULL, shares_micros TEXT NOT NULL, value_micros TEXT NOT NULL, price_micros TEXT NOT NULL, reversal_of TEXT, reason TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ledger_entry (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, member_id TEXT NOT NULL, actor_id TEXT NOT NULL, available_delta TEXT NOT NULL, locked_delta TEXT NOT NULL, float_delta TEXT NOT NULL, notional_delta TEXT NOT NULL, causation_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wager (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, owner_id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('straight','teaser','parlay')), risk_micros TEXT NOT NULL, accepted_odds INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','won','lost','refunded')), ruleset_version TEXT NOT NULL, settled_result_version TEXT, confirmed_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wager_leg (id TEXT PRIMARY KEY, wager_id TEXT NOT NULL, event_id TEXT NOT NULL, league TEXT NOT NULL, canonical_book TEXT NOT NULL, retrieved_at TEXT NOT NULL, policy_version TEXT NOT NULL, offer_version TEXT NOT NULL, canonical_offer_id TEXT, canonical_proof_json TEXT, market TEXT NOT NULL, selection TEXT NOT NULL, original_line TEXT, original_odds INTEGER NOT NULL, teaser_adjustment TEXT, adjusted_line TEXT, event_starts_at TEXT NOT NULL, is_super_bowl INTEGER NOT NULL DEFAULT 0, grade TEXT, result_version TEXT, home_score INTEGER, away_score INTEGER)`,
  `CREATE TABLE IF NOT EXISTS wager_leg_snapshot (wager_leg_id TEXT PRIMARY KEY, home_team TEXT NOT NULL, away_team TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settlement (id TEXT PRIMARY KEY, wager_id TEXT NOT NULL, result_version TEXT NOT NULL, outcome TEXT NOT NULL, return_micros TEXT NOT NULL, profit_micros TEXT NOT NULL, settled_odds INTEGER, source_result_json TEXT NOT NULL, reversal_of TEXT, actor_id TEXT NOT NULL DEFAULT 'system', reason TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wager_correction (id TEXT PRIMARY KEY, wager_id TEXT NOT NULL, actor_id TEXT NOT NULL, reason TEXT NOT NULL, source_result_json TEXT NOT NULL, replacement_result_json TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS administration_audit (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL, subject_id TEXT NOT NULL, reason TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
  /** One durable polling lifecycle per referenced event: normal polls never exhaust; provider failures use bounded backoff before coverage resumes. */
  `CREATE TABLE IF NOT EXISTS event_reconciliation (event_id TEXT PRIMARY KEY, event_starts_at TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('open','final_15','final_24','complete')), attempts INTEGER NOT NULL DEFAULT 0, error_attempts INTEGER NOT NULL DEFAULT 0, deadline_at TEXT, next_attempt_at TEXT, final_observed_at TEXT, last_error TEXT)`,
  `CREATE TABLE IF NOT EXISTS event_result_snapshot (event_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, correction_version TEXT NOT NULL, observed_at TEXT NOT NULL)`,
  /** Frozen provider evidence actually applied to one season. Rows are append-only and ordered within that season. */
  `CREATE TABLE IF NOT EXISTS season_provider_result (season_id TEXT NOT NULL, event_id TEXT NOT NULL, league TEXT NOT NULL, correction_version TEXT NOT NULL, result_json TEXT NOT NULL, observed_at TEXT NOT NULL, append_order INTEGER NOT NULL, PRIMARY KEY(season_id, event_id, league, correction_version), UNIQUE(season_id, append_order))`,

  /** Provider-derived Super Bowl identity is immutable; only a commissioner can confirm it for closure. */
  `CREATE TABLE IF NOT EXISTS season_super_bowl (season_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, provider_event_name TEXT NOT NULL, event_starts_at TEXT, confirmed_at TEXT)`,
  /** Active seasons independently and durably discover their provider-derived Super Bowl candidate. */
  `CREATE TABLE IF NOT EXISTS season_super_bowl_reconciliation (season_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, error_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT)`,
  seasonClosureReminderDdl,
  ...survivorSchema,
  `CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, version TEXT NOT NULL, payload_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, delivered_at TEXT, last_error TEXT, created_at TEXT NOT NULL)`,
  /** Matches the retryable predicate in outbox.ts; delivered/exhausted history stays out of hot reads. */
  `CREATE INDEX IF NOT EXISTS outbox_pending_retry_idx ON outbox(next_attempt_at) WHERE delivered_at IS NULL AND attempts < 5`,
  `CREATE TABLE IF NOT EXISTS season_annotation (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, actor_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS processed_command (id TEXT PRIMARY KEY, type TEXT NOT NULL, actor_id TEXT NOT NULL, request_json TEXT NOT NULL, response_json TEXT NOT NULL, expires_at TEXT NOT NULL)`,
  /** Bound repeated settlement/view lookups and expired-command cleanup to matching rows. */
  `CREATE INDEX IF NOT EXISTS wager_leg_by_wager ON wager_leg(wager_id, id)`,
  `CREATE INDEX IF NOT EXISTS settlement_by_wager ON settlement(wager_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS settlement_by_reversal ON settlement(reversal_of)`,
  `CREATE INDEX IF NOT EXISTS processed_command_by_expiry ON processed_command(expires_at)`,
  /** Authoritative quote bindings survive D1 changes and are compared before any placement mutation. */
  `CREATE TABLE IF NOT EXISTS wager_quote (actor_id TEXT NOT NULL, quote_key TEXT NOT NULL, fingerprint TEXT NOT NULL, wager_id TEXT NOT NULL, kind TEXT NOT NULL, terms_json TEXT NOT NULL, command_version TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(actor_id, quote_key))`
] as const;

/** Rebuilds only the legacy wager CHECK and adds effective settlement odds. Caller owns the transaction. */
export const migratePoolStorage = (sql: SqlStorage): void => {
  const wagerDdl = [...sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wager'")][0]?.sql ?? "";
  if (wagerDdl && !wagerDdl.includes("'parlay'")) {
    sql.exec("CREATE TABLE wager_parlay_migration (id TEXT PRIMARY KEY, season_id TEXT NOT NULL, owner_id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('straight','teaser','parlay')), risk_micros TEXT NOT NULL, accepted_odds INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','won','lost','refunded')), ruleset_version TEXT NOT NULL, settled_result_version TEXT, confirmed_at TEXT NOT NULL)");
    sql.exec("INSERT INTO wager_parlay_migration (rowid,id,season_id,owner_id,type,risk_micros,accepted_odds,status,ruleset_version,settled_result_version,confirmed_at) SELECT rowid,id,season_id,owner_id,type,risk_micros,accepted_odds,status,ruleset_version,settled_result_version,confirmed_at FROM wager ORDER BY rowid");
    sql.exec("DROP TABLE wager");
    sql.exec("ALTER TABLE wager_parlay_migration RENAME TO wager");
  }
  const settlementColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(settlement)")];
  if (settlementColumns.length && !settlementColumns.some((column) => column.name === "settled_odds")) sql.exec("ALTER TABLE settlement ADD COLUMN settled_odds INTEGER");
};

/** Idempotently upgrades existing PoolDO SQLite files without depending on wall-clock time. */
export const migrateAdditivePoolStorage = (sql: SqlStorage): void => {
  // Recreate the additive reminder table when upgrading an existing SQLite-backed PoolDO.
  sql.exec(seasonClosureReminderDdl);
  const columns = [...sql.exec<{ name: string }>("PRAGMA table_info(season)")];
  if (!columns.some((column) => column.name === "created_at")) sql.exec("ALTER TABLE season ADD COLUMN created_at TEXT");
  // Historical draft rows have no lifecycle timestamp. The fixed epoch makes their backfill stable across restarts.
  sql.exec("UPDATE season SET created_at = COALESCE(NULLIF(created_at, ''), opened_at, closed_at, '1970-01-01T00:00:00.000Z') WHERE created_at IS NULL OR created_at = ''");
  if (!columns.some((column) => column.name === "ruleset_version")) sql.exec("ALTER TABLE season ADD COLUMN ruleset_version TEXT");
  if (!columns.some((column) => column.name === "nfl_season_year")) sql.exec(`ALTER TABLE season ADD COLUMN ${nflSeasonYearColumn}`);
  // Seasons created before ruleset snapshots all used the sole fixed table available at that time.
  sql.exec("UPDATE season SET ruleset_version = ? WHERE ruleset_version IS NULL OR ruleset_version = ''", SHARE_POOL_RULESET_ID);
  const wagerLegColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(wager_leg)")];
  if (!wagerLegColumns.some((column) => column.name === "home_score")) sql.exec("ALTER TABLE wager_leg ADD COLUMN home_score INTEGER");
  if (!wagerLegColumns.some((column) => column.name === "away_score")) sql.exec("ALTER TABLE wager_leg ADD COLUMN away_score INTEGER");
  const poolColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(pool)")];
  if (!poolColumns.some((column) => column.name === "max_side_bet_micros")) sql.exec("ALTER TABLE pool ADD COLUMN max_side_bet_micros TEXT NOT NULL DEFAULT '800000000'");
  sql.exec("UPDATE pool SET max_side_bet_micros = '800000000' WHERE max_side_bet_micros IS NULL OR max_side_bet_micros = ''");
  if (!poolColumns.some((column) => column.name === "commissioner_notice")) sql.exec("ALTER TABLE pool ADD COLUMN commissioner_notice TEXT CHECK(commissioner_notice IS NULL OR length(trim(commissioner_notice)) BETWEEN 1 AND 500)");
  if (!poolColumns.some((column) => column.name === "pool_type")) sql.exec(`ALTER TABLE pool ADD COLUMN ${poolTypeColumn}`);
  // SQLite cannot relax a column CHECK in place, so a deployed rules column still carrying the
  // original 4000 bound rebuilds the pool table under the canonical DDL. The copy runs only while
  // the fresh table is empty, so a crash between copy and drop resumes without duplicating the row.
  const rulesBound = /commissioner_rules[\s\S]*?BETWEEN 1 AND (\d+)/.exec(String([...sql.exec<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pool'")][0]?.sql ?? ""))?.[1];
  const legacyRulesTable = [...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pool_rules_limit_migration'")].length > 0;
  if (legacyRulesTable || (rulesBound !== undefined && rulesBound !== "20000")) {
    if (!legacyRulesTable) sql.exec("ALTER TABLE pool RENAME TO pool_rules_limit_migration");
    sql.exec(poolTableDdl);
    const rebuiltColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(pool)")];
    if (!rebuiltColumns.some((column) => column.name === "commissioner_rules")) sql.exec("ALTER TABLE pool ADD COLUMN commissioner_rules TEXT CHECK(commissioner_rules IS NULL OR length(trim(commissioner_rules)) BETWEEN 1 AND 20000)");
    const legacyPoolType = [...sql.exec<{ name: string }>("PRAGMA table_info(pool_rules_limit_migration)")].some((column) => column.name === "pool_type") ? "pool_type" : "'share'";
    sql.exec(`INSERT INTO pool (id, slug, name, commissioner_id, password_hash, password_version, signups_open, max_side_bet_micros, commissioner_notice, commissioner_rules, active_season_id, command_version, pool_type) SELECT id, slug, name, commissioner_id, password_hash, password_version, signups_open, max_side_bet_micros, commissioner_notice, commissioner_rules, active_season_id, command_version, ${legacyPoolType} FROM pool_rules_limit_migration WHERE NOT EXISTS (SELECT 1 FROM pool)`);
    sql.exec("DROP TABLE pool_rules_limit_migration");
  }
  if (![...sql.exec<{ name: string }>("PRAGMA table_info(pool)")].some((column) => column.name === "commissioner_rules")) sql.exec("ALTER TABLE pool ADD COLUMN commissioner_rules TEXT CHECK(commissioner_rules IS NULL OR length(trim(commissioner_rules)) BETWEEN 1 AND 20000)");
  const boardColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(message_board_entry)")];
  if (!boardColumns.some((column) => column.name === "is_announcement")) sql.exec("ALTER TABLE message_board_entry ADD COLUMN is_announcement INTEGER NOT NULL DEFAULT 0");
  sql.exec("UPDATE message_board_entry SET is_announcement = 0 WHERE is_announcement IS NULL");
  const superBowlColumns = [...sql.exec<{ name: string }>("PRAGMA table_info(season_super_bowl)")];
  if (!superBowlColumns.some((column) => column.name === "event_starts_at")) sql.exec("ALTER TABLE season_super_bowl ADD COLUMN event_starts_at TEXT");
  const survivorGameColumns = new Set([...sql.exec<{ name: string }>("PRAGMA table_info(survivor_game)")].map(column => column.name));
  if (survivorGameColumns.size) {
    if (!survivorGameColumns.has("postponed_revision")) {
      sql.exec("ALTER TABLE survivor_game ADD COLUMN postponed_revision INTEGER");
      sql.exec("UPDATE survivor_game SET postponed_revision=revision WHERE status='postponed' AND revealed_at IS NULL");
    }
    if (!survivorGameColumns.has("provider_block")) sql.exec(`ALTER TABLE survivor_game ADD COLUMN ${survivorProviderBlockColumn}`);
    if (!survivorGameColumns.has("lock_eligible")) {
      // Earlier pre-release builds did not preserve eligibility at lock. There is no safe historical backfill.
      if (sql.exec("SELECT 1 FROM survivor_game LIMIT 1").toArray().length) throw new Error("SURVIVOR_REPLAY_STORAGE_RESET_REQUIRED");
      sql.exec("ALTER TABLE survivor_game ADD COLUMN lock_eligible INTEGER CHECK(lock_eligible IN (0,1))");
    }
    if (!survivorGameColumns.has("pick_available_lock_at")) sql.exec("ALTER TABLE survivor_game ADD COLUMN pick_available_lock_at TEXT");
  }
  for (const [table, name, type] of [["survivor_result", "cancellation_effective_at", "TEXT"], ["survivor_hold", "schedule_revision", "INTEGER"]]) {
    const existing = [...sql.exec<{ name: string }>(`PRAGMA table_info(${table})`)];
    if (existing.length && !existing.some(column => column.name === name)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
};
