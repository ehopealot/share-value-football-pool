import { superBowlCloseAt } from "../domain/betting-week";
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
export async function runSettlementAlarm(state: DurableObjectState, db: D1Database, source: ResultSource = new D1ResultSource(db), now: number | AlarmInvocationInfo = Date.now(), onFailure?: () => void): Promise<number | null> {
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

  const championship = [...state.storage.sql.exec<Row>("SELECT sb.event_id, sb.event_starts_at FROM season_super_bowl sb JOIN season s ON s.id = sb.season_id WHERE s.state = 'active' AND sb.event_starts_at IS NOT NULL LIMIT 1")][0];
  const closeAt = championship ? superBowlCloseAt(new Date(String(championship.event_starts_at))) : null;
  if (championship) state.storage.sql.exec("INSERT OR IGNORE INTO event_reconciliation (event_id, event_starts_at, phase, attempts, error_attempts, next_attempt_at) VALUES (?, ?, 'open', 0, 0, ?)", championship.event_id, championship.event_starts_at, at(now));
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
      settleWagers(state.storage.sql, snapshots, observedAt, now);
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
  // The correction polls may already have finished on Monday. Use the retained
  // final at the deadline; unresolved tickets trigger another check when settled.
  if (!due.length && closeAt !== null && closeAt <= now) state.storage.transactionSync(() => settleWagers(state.storage.sql, [], undefined, now));
  const next = [...state.storage.sql.exec<Row>("SELECT next_attempt_at FROM (SELECT next_attempt_at FROM event_reconciliation WHERE phase <> 'complete' AND next_attempt_at IS NOT NULL UNION ALL SELECT r.next_attempt_at FROM season_super_bowl_reconciliation r JOIN season s ON s.id = r.season_id AND s.state = 'active' LEFT JOIN season_super_bowl sb ON sb.season_id = r.season_id WHERE sb.season_id IS NULL AND r.next_attempt_at IS NOT NULL) ORDER BY next_attempt_at LIMIT 1")][0];
  const nextPoll = next ? Date.parse(String(next.next_attempt_at)) : null;
  return closeAt !== null && closeAt > now ? Math.min(nextPoll ?? Infinity, closeAt) : nextPoll;
}
