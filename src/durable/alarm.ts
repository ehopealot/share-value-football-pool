import { readPublishedNflWeeks, type NflScheduleSource } from "../odds/nfl-schedule";
import { applySurvivorObservations, survivorLifecycle } from "./pick-commands";
import { nextSurvivorDeadline } from "./scheduling";
import { SURVIVOR_LAST_WEEK } from "../domain/survivor";
import { systemClock, type Clock } from "../platform/clock";
import { D1ResultSource, type FinalResultVersion, type ResultSource } from "../odds/result-source";
import { providerResultIdentity, settleWagers } from "./settlement";
type Row = Record<string, SqlStorageValue>;
const FINAL_15_MINUTES = 15 * 60 * 1000;
const FINAL_24_HOURS = 24 * 60 * 60 * 1000;
const MAX_PROVIDER_ERROR_ATTEMPTS = 8;
const retryDelay = (attempts: number) => Math.min(60 * 60 * 1000, 2 * 60 * 1000 * 2 ** Math.min(attempts, 5));
const at = (ms: number) => new Date(ms).toISOString();
const terminal = (r: FinalResultVersion | undefined) => r !== undefined && (r.status === "cancelled" || r.status === "no_contest" || (r.status === "final" && r.homeScore !== null && r.awayScore !== null));

/** Uses the local proximity-to-kickoff polling schedule; ordinary open/incomplete results never consume error retries. */
const normalPollDelay = (eventStartsAt: SqlStorageValue, now: number) => {
  const untilStart = new Date(String(eventStartsAt)).getTime() - now;
  if (untilStart > 24 * 60 * 60 * 1000) return 6 * 60 * 60 * 1000;
  if (untilStart > 60 * 60 * 1000) return 30 * 60 * 1000;
  if (untilStart > 0) return 5 * 60 * 1000;
  return 2 * 60 * 1000;
};

/** Reconciles due event lifecycles and retains terminal snapshots for multi-leg tickets. */
export async function runSettlementAlarm(state: DurableObjectState, db: D1Database, source: ResultSource = new D1ResultSource(db), now: number | AlarmInvocationInfo = Date.now(), onFailure?: () => void, clock: Clock = systemClock): Promise<number | null> {
  // Cloudflare may invoke an alarm handler with implementation metadata; never let that turn a lifecycle alarm into an invalid timestamp.
  now = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const reportFailure = () => { try { onFailure?.(); } catch { /* alerting cannot affect settlement retries */ } };
  const discoveryDue = [...state.storage.sql.exec<Row>("SELECT r.season_id, r.attempts, r.error_attempts FROM season_super_bowl_reconciliation r JOIN season s ON s.id = r.season_id AND s.state = 'active' LEFT JOIN season_super_bowl sb ON sb.season_id = r.season_id WHERE sb.season_id IS NULL AND r.next_attempt_at <= ? ORDER BY r.next_attempt_at", at(now))];
  if (discoveryDue.length) try {
    const candidate = (await source.getScheduledSuperBowls?.() ?? [])[0];
    await state.storage.transaction(async () => {
      for (const lifecycle of discoveryDue) {
        if (candidate) {
          state.storage.sql.exec("INSERT OR IGNORE INTO season_super_bowl (season_id, event_id, provider_event_name, event_starts_at) VALUES (?, ?, ?, ?)", lifecycle.season_id, candidate.eventId, candidate.eventName, candidate.startsAt);
          state.storage.sql.exec("UPDATE season_super_bowl_reconciliation SET attempts = ?, error_attempts = 0, next_attempt_at = NULL, last_error = NULL WHERE season_id = ?", Number(lifecycle.attempts) + 1, lifecycle.season_id);
        } else state.storage.sql.exec("UPDATE season_super_bowl_reconciliation SET attempts = ?, error_attempts = 0, next_attempt_at = ?, last_error = 'SUPER_BOWL_NOT_SCHEDULED' WHERE season_id = ?", Number(lifecycle.attempts) + 1, at(now + 6 * 60 * 60 * 1000), lifecycle.season_id);
      }
    });
  } catch (error) {
    await state.storage.transaction(async () => {
      for (const lifecycle of discoveryDue) {
        const errors = Number(lifecycle.error_attempts) + 1;
        const exhausted = errors >= MAX_PROVIDER_ERROR_ATTEMPTS;
        state.storage.sql.exec("UPDATE season_super_bowl_reconciliation SET error_attempts = ?, next_attempt_at = ?, last_error = ? WHERE season_id = ?", exhausted ? 0 : errors, at(now + (exhausted ? 6 * 60 * 60 * 1000 : retryDelay(errors))), exhausted ? "SUPER_BOWL_PROVIDER_RETRIES_EXHAUSTED_RECOVERING" : error instanceof Error ? error.message.slice(0, 200) : "RESULT_SOURCE_FAILED", lifecycle.season_id);
      }
    });
    reportFailure();
  }

  const due = [...state.storage.sql.exec<Row>("SELECT event_id, event_starts_at, phase, attempts, error_attempts, final_observed_at FROM event_reconciliation WHERE phase <> 'complete' AND next_attempt_at <= ? ORDER BY next_attempt_at", at(now))];
  if (due.length) try {
    const dueIds = due.map((r) => String(r.event_id));
    const results = await source.getFinalResults(dueIds);
    const byEvent = new Map(results.map((r) => [r.eventId, r]));
    await state.storage.transaction(async () => {
      for (const result of results) if (terminal(result)) state.storage.sql.exec("INSERT OR REPLACE INTO event_result_snapshot (event_id, result_json, correction_version, observed_at) VALUES (?, ?, ?, ?)", result.eventId, JSON.stringify(result), result.correctionVersion, at(now));
      const snapshotRows = [...state.storage.sql.exec<Row>("SELECT result_json, observed_at FROM event_result_snapshot")];
      const snapshots = snapshotRows.map((r) => JSON.parse(String(r.result_json)) as FinalResultVersion);
      const observedAt = new Map(snapshotRows.map((row) => {
        const result = JSON.parse(String(row.result_json)) as FinalResultVersion;
        return [providerResultIdentity(result), String(row.observed_at)];
      }));
      settleWagers(state.storage.sql, snapshots, observedAt, clock);
      for (const lifecycle of due) {
        const result = byEvent.get(String(lifecycle.event_id));
        if (!terminal(result)) {
          state.storage.sql.exec("UPDATE event_reconciliation SET attempts = ?, error_attempts = 0, next_attempt_at = ?, last_error = ? WHERE event_id = ?", Number(lifecycle.attempts) + 1, at(now + normalPollDelay(lifecycle.event_starts_at, now)), result?.status === "final" ? "FINAL_SCORES_INCOMPLETE" : "RESULT_NOT_TERMINAL", lifecycle.event_id);
          continue;
        }
        const observed = lifecycle.final_observed_at ? new Date(String(lifecycle.final_observed_at)).getTime() : now;
        if (String(lifecycle.phase) === "open") state.storage.sql.exec("UPDATE event_reconciliation SET phase = 'final_15', attempts = 0, error_attempts = 0, final_observed_at = ?, deadline_at = ?, next_attempt_at = ?, last_error = NULL WHERE event_id = ?", at(observed), at(observed + FINAL_15_MINUTES), at(observed + FINAL_15_MINUTES), lifecycle.event_id);
        else if (String(lifecycle.phase) === "final_15") state.storage.sql.exec("UPDATE event_reconciliation SET phase = 'final_24', attempts = 0, error_attempts = 0, deadline_at = ?, next_attempt_at = ?, last_error = NULL WHERE event_id = ?", at(observed + FINAL_24_HOURS), at(observed + FINAL_24_HOURS), lifecycle.event_id);
        else state.storage.sql.exec("UPDATE event_reconciliation SET phase = 'complete', next_attempt_at = NULL, last_error = NULL WHERE event_id = ?", lifecycle.event_id);
      }
    });
  } catch (error) {
    await state.storage.transaction(async () => {
      for (const lifecycle of due) {
        const errors = Number(lifecycle.error_attempts) + 1;
        const exhausted = errors >= MAX_PROVIDER_ERROR_ATTEMPTS;
        // A provider outage may back off only a bounded number of times; it cannot abandon an accepted event.
        state.storage.sql.exec("UPDATE event_reconciliation SET error_attempts = ?, next_attempt_at = ?, last_error = ? WHERE event_id = ?", exhausted ? 0 : errors, at(now + (exhausted ? normalPollDelay(lifecycle.event_starts_at, now) : retryDelay(errors))), exhausted ? "RESULT_PROVIDER_RETRIES_EXHAUSTED_RECOVERING" : error instanceof Error ? error.message.slice(0, 200) : "RESULT_SOURCE_FAILED", lifecycle.event_id);
      }
    });
    reportFailure();
  }
  const next = [...state.storage.sql.exec<Row>("SELECT next_attempt_at FROM (SELECT next_attempt_at FROM event_reconciliation WHERE phase <> 'complete' AND next_attempt_at IS NOT NULL UNION ALL SELECT r.next_attempt_at FROM season_super_bowl_reconciliation r JOIN season s ON s.id = r.season_id AND s.state = 'active' LEFT JOIN season_super_bowl sb ON sb.season_id = r.season_id WHERE sb.season_id IS NULL AND r.next_attempt_at IS NOT NULL) ORDER BY next_attempt_at LIMIT 1")][0];
  return next ? new Date(String(next.next_attempt_at)).getTime() : null;
}

const SURVIVOR_RESULT_RETRY_MS = 5 * 60_000;
const SURVIVOR_SCHEDULE_RETRY_MS = 30 * 60_000;
const SURVIVOR_ARCHIVE_RETRY_MS = 24 * 60 * 60_000;

/** Re-check one NFL season (at most 272 exact games), independently of submissions. */
export async function runSurvivorAlarm(state: DurableObjectState, db: D1Database, source: NflScheduleSource, clock: Clock, onLifecycleChange: () => void, onFailure: () => void) {
  const sql = state.storage.sql;
  const lifecycle = survivorLifecycle(sql);
  if (!lifecycle) return null;
  const currentTime = clock.now();
  const now = currentTime.toISOString();
  // A grace/outbox-only wakeup need not spend D1 I/O. A due lock must sample fresh schedule evidence even if the poll is not due.
  const crossedLock = sql.exec(`SELECT 1 FROM survivor_game WHERE season_id=? AND week<=? AND prelock_cancel=0
     AND revealed_at IS NULL AND (lock_at<=? OR kickoff<=?) LIMIT 1`, lifecycle.season_id, lifecycle.current_week + 1, now, now).toArray().length !== 0;
  if (lifecycle.next_check_at > now && !crossedLock) return nextSurvivorDeadline(sql, lifecycle.season_id, now);
  try {
    const slates = await readPublishedNflWeeks(db, {
      seasonYear: lifecycle.nfl_season_year, firstWeek: 1, lastWeek: Math.min(SURVIVOR_LAST_WEEK, lifecycle.current_week + (lifecycle.state === "active" ? 1 : 0)), now: currentTime, source
    });
    if (!slates.length) throw new Error("NFL_SCHEDULE_UNVERIFIED");
    const ids = slates.flatMap(week => week.games.flatMap(game => game.provider.state === "observed" && game.providerEventId &&
      ["final", "cancelled", "no_contest"].includes(game.provider.status) ? [game.providerEventId] : []));
    const resultSource = new D1ResultSource(db);
    const results: FinalResultVersion[] = [];
    // SQLite's D1 binding parameter count is capped; keep a fixed upper bound for a whole regular season.
    for (let index = 0; index < ids.length; index += 90) results.push(...await resultSource.getFinalResults(ids.slice(index, index + 90), now));
    state.storage.transactionSync(() => {
      const latest = survivorLifecycle(sql);
      if (!latest || latest.season_id !== lifecycle.season_id || latest.state !== lifecycle.state || latest.current_week !== lifecycle.current_week || latest.next_check_at !== lifecycle.next_check_at) return;
      if (applySurvivorObservations(sql, latest, slates, results, now)) onLifecycleChange();
      const current = survivorLifecycle(sql)!;
      const inProgress = sql.exec(`SELECT 1 FROM survivor_game WHERE season_id=? AND week=? AND result_id IS NULL AND (lock_at<=? OR status='postponed') LIMIT 1`, current.season_id, current.current_week, now).toArray().length;
      const cadence = current.state === "closed" ? SURVIVOR_ARCHIVE_RETRY_MS : inProgress ? SURVIVOR_RESULT_RETRY_MS : SURVIVOR_SCHEDULE_RETRY_MS;
      sql.exec("UPDATE survivor_season SET next_check_at=? WHERE season_id=?", at(currentTime.getTime() + cadence), latest.season_id);
    });
  } catch (error) {
    onFailure();
    console.error({ event: "survivor_observation_failed", category: error instanceof Error && error.message === "SURVIVOR_SCHEDULE_CONFLICT" ? "schedule_conflict" : "source_or_storage" });
    state.storage.transactionSync(() => {
      const latest = survivorLifecycle(sql);
      if (latest?.season_id === lifecycle.season_id && latest.next_check_at === lifecycle.next_check_at) sql.exec("UPDATE survivor_season SET next_check_at=? WHERE season_id=?", at(currentTime.getTime() + SURVIVOR_RESULT_RETRY_MS), lifecycle.season_id);
    });
  }
  const latest = survivorLifecycle(sql);
  return latest ? nextSurvivorDeadline(sql, latest.season_id, now) : null;
}
