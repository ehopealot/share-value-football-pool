import { gradeSurvivorPick, survivorPickLocked, survivorWinners, SURVIVOR_LAST_WEEK, type SurvivorElimination, type SurvivorGrade, type SurvivorResult } from "../domain/survivor";
import type { NflTeamId, PublishedNflGame, PublishedNflWeek } from "../odds/nfl-schedule";
import type { FinalResultVersion } from "../odds/result-source";
import type { PoolCommand } from "./pool-commands";

export type SurvivorLifecycle = { season_id: string; current_week: number; frozen_at: string | null; next_check_at: string; state: "active" | "closed"; nfl_season_year: number };
export type SurvivorWeek = { week: number; opened_at: string | null; settled_at: string | null; missed_at: string | null; miss_floor: string | null; waived: number };
export type SurvivorGame = {
  game_id: string; week: number; home_team: NflTeamId; away_team: NflTeamId; kickoff: string | null; lock_at: string | null;
  status: PublishedNflGame["status"]; revision: number; provider_event_id: string | null; prelock_cancel: number; revealed_at: string | null; result_id: number | null;
  postponed_revision: number | null; provider_block: "conflict" | "started" | null; lock_eligible: number | null; pick_available_lock_at: string | null;
};
export type SurvivorPick = { week: number; member_id: string; revision: number; game_id: string; team_id: NflTeamId; saved_at: string };
export type SurvivorEntry = { member_id: string; eliminated_week: number | null; elimination: SurvivorElimination | null; winner: number };
export type SurvivorHold = {
  id: number; week: number; kind: "correction_review" | "schedule_restoration" | "delayed_results" | "no_eligible_games"; evidence_id: number | null; prior_result_id: number | null; game_id: string | null;
  created_at: string; resolved_at: string | null; actor_id: string | null; reason: string | null; disposition: string | null; schedule_revision: number | null;
};
export type SurvivorResultRow = {
  id: number; game_id: string; version: string; source: "provider" | "schedule" | "commissioner"; status: SurvivorResult["status"];
  home_score: number | null; away_score: number | null; observed_at: string; cancellation_effective_at: string | null;
};
const first = <T extends Record<string, SqlStorageValue>>(sql: SqlStorage, query: string, ...params: SqlStorageValue[]) => sql.exec<T>(query, ...params).toArray()[0];
const rows = <T extends Record<string, SqlStorageValue>>(sql: SqlStorage, query: string, ...params: SqlStorageValue[]) => sql.exec<T>(query, ...params).toArray();
const futureTime = (now: string, delay: number) => new Date(Date.parse(now) + delay).toISOString();
const terminal = (status: string | undefined): status is "cancelled" | "no_contest" => status === "cancelled" || status === "no_contest";
const gamesFor = (sql: SqlStorage, seasonId: string, week: number) => rows<SurvivorGame>(sql, "SELECT * FROM survivor_game WHERE season_id = ? AND week = ? ORDER BY kickoff, game_id", seasonId, week);
const weekFor = (sql: SqlStorage, seasonId: string, week: number) => first<SurvivorWeek>(sql, "SELECT * FROM survivor_week WHERE season_id = ? AND week = ?", seasonId, week);
const pending = (sql: SqlStorage, seasonId: string) => rows<SurvivorHold>(sql, "SELECT * FROM survivor_hold WHERE season_id = ? AND resolved_at IS NULL ORDER BY id", seasonId);

/** The active contest, or the latest closed contest still eligible for audited review until rollover. */
export function survivorLifecycle(sql: SqlStorage): SurvivorLifecycle | undefined {
  return first<SurvivorLifecycle>(sql, `SELECT l.*, s.state, s.nfl_season_year FROM survivor_season l JOIN season s ON s.id=l.season_id
    WHERE s.state IN ('active','closed') ORDER BY s.state='active' DESC, s.nfl_season_year DESC LIMIT 1`);
}

function facts(game: PublishedNflGame) {
  const provider = game.provider.state === "observed" ? game.provider : undefined;
  const status: SurvivorGame["status"] = terminal(game.status) ? game.status : terminal(provider?.status) ? provider.status :
    game.status === "postponed" || provider?.status === "postponed" ? "postponed" : "scheduled";
  const cancelledAt = terminal(game.status) ? game.statusSince : terminal(provider?.status) ? provider.finalizedAt : null;
  return { status, cancelledAt, prelockCancel: terminal(status) && (game.lockAt === null || (cancelledAt !== null && cancelledAt < game.lockAt)), provider };
}

const providerStarted = (game: PublishedNflGame) => game.provider.state === "observed" && (game.provider.status === "in_progress" || game.provider.status === "final");
const scoredStart = (game: PublishedNflGame) => game.kickoff !== null && game.provider.state === "observed" &&
  providerStarted(game) && game.provider.hasScores && game.provider.observedAt >= game.kickoff;

function observedStart(game: PublishedNflGame, terms: SurvivorGame, now: string, recordingVoid: boolean) {
  if (terms.prelock_cancel || terms.provider_block === "conflict" || game.kickoff === null || game.kickoff > now) return null;
  // Neither a void nor a clock-derived in_progress lifts the privacy restriction of an unstarted postponement.
  return scoredStart(game) || (!recordingVoid && terms.result_id === null && terms.postponed_revision === null && terms.status === "scheduled") ? game.kickoff : null;
}

export function survivorGameAvailable(game: SurvivorGame, now: string) {
  return game.status === "scheduled" && game.provider_block === null && !game.prelock_cancel &&
    game.result_id === null && game.revealed_at === null && !survivorPickLocked(game.lock_at, now);
}

function restoredBeforeLock(stored: SurvivorGame, game: PublishedNflGame) {
  return stored.prelock_cancel !== 0 && stored.revealed_at === null && game.statusSinceRevision > stored.revision &&
    (stored.lock_at === null || stored.lock_at > game.statusSince) && !survivorPickLocked(game.lockAt, game.statusSince) &&
    game.status === "scheduled";
}

const canRestore = (stored: SurvivorGame, game: PublishedNflGame) => restoredBeforeLock(stored, game) && facts(game).status === "scheduled";

function currentGameTerms(game: PublishedNflGame, { week, revision }: Pick<PublishedNflWeek, "week" | "revision">, stored?: SurvivorGame, restore = false): SurvivorGame {
  const { status, prelockCancel } = facts(game);
  const postponed = stored?.postponed_revision ?? null;
  const reviewedReschedule = postponed !== null && game.status === "scheduled" && game.kickoff !== null &&
    (game.statusSinceRevision > postponed || (stored && revision > Math.max(postponed, stored.revision) && game.kickoff !== stored.kickoff));
  const postponedRevision = stored?.revealed_at || scoredStart(game) ? null : status === "postponed" ? revision : reviewedReschedule ? null : postponed;
  const resultId = restore ? null : stored?.result_id ?? null;
  return { game_id: game.id, week, home_team: game.home, away_team: game.away, kickoff: game.kickoff, lock_at: game.lockAt,
    status: status === "scheduled" && postponedRevision !== null ? "postponed" : status, revision, provider_event_id: game.providerEventId,
    provider_block: game.provider.state === "conflict" ? "conflict" : providerStarted(game) ? "started" : null,
    prelock_cancel: resultId !== null ? stored!.prelock_cancel : Number(prelockCancel), revealed_at: stored?.revealed_at ?? null,
    result_id: resultId, postponed_revision: postponedRevision, lock_eligible: stored && stored.lock_at === game.lockAt ? stored.lock_eligible : null,
    pick_available_lock_at: stored?.pick_available_lock_at ?? null };
}

function rememberPostponement(sql: SqlStorage, seasonId: string, prior: SurvivorGame, terms: SurvivorGame) {
  const availableLock = terms.postponed_revision === null ? prior.pick_available_lock_at : null;
  if (prior.postponed_revision !== terms.postponed_revision || prior.pick_available_lock_at !== availableLock) {
    sql.exec("UPDATE survivor_game SET postponed_revision=?, pick_available_lock_at=? WHERE season_id=? AND game_id=?",
      terms.postponed_revision, availableLock, seasonId, prior.game_id);
  }
}

function eligibilityAtLock(game: PublishedNflGame, terms: SurvivorGame, prior: SurvivorGame | undefined, now: string) {
  const lock = terms.lock_at;
  if (!lock || lock > now) return null;
  if (terms.lock_eligible !== null) return terms.lock_eligible;
  const provider = game.provider.state === "observed" ? game.provider : undefined;
  // Being reported started at the expected lock is normal. A conflict or an early start cannot establish availability.
  if (terms.status !== "scheduled" || terms.prelock_cancel || terms.result_id !== null || terms.provider_block === "conflict" ||
    (terms.provider_block === "started" && (!provider || provider.observedAt < lock))) return 0;
  if (!prior || (prior.status === "scheduled" && prior.provider_block === null && prior.postponed_revision === null && prior.result_id === null && !prior.prelock_cancel)) return 1;
  // Do not infer a pre-lock repair from a matched observation at or after lock. An accepted pick at this lock is prior evidence.
  if (terms.pick_available_lock_at === lock || (provider && provider.observedAt < lock)) return 1;
  if (prior.prelock_cancel && prior.provider_block === null && prior.postponed_revision === null && restoredBeforeLock(prior, game)) return 1;
  return 0;
}

const validated = (week: PublishedNflWeek) => week.games.length > 0 && week.games.every(game => {
  const { status } = facts(game);
  return terminal(status) || (game.kickoff !== null && game.lockAt !== null);
});

/** Week 1 may bind while provider IDs are unmapped: odds and provider discovery are not schedule authority. */
export function openSurvivorSeason(sql: SqlStorage, seasonId: string, slates: PublishedNflWeek[], now: string) {
  const firstWeek = slates.find(week => week.week === 1);
  if (!firstWeek || !validated(firstWeek)) throw new Error("NFL_SCHEDULE_UNVERIFIED");
  // A reviewed reschedule never extends a lock already reached before the pool opened.
  const playable = firstWeek.games.map(game => currentGameTerms(game, firstWeek)).filter(game => !game.prelock_cancel);
  if (playable.some(game => survivorPickLocked(game.lock_at, now) || game.provider_block === "started")) throw new Error("SURVIVOR_WEEK_ONE_STARTED");
  if (!playable.some(game => survivorGameAvailable(game, now))) throw new Error("NFL_SCHEDULE_UNVERIFIED");
  if (first(sql, "SELECT 1 FROM survivor_hold h JOIN survivor_season l USING(season_id) JOIN season s ON s.id=l.season_id WHERE s.state='closed' AND h.resolved_at IS NULL AND h.kind IN ('correction_review','schedule_restoration') AND s.id=(SELECT id FROM season WHERE state='closed' ORDER BY nfl_season_year DESC LIMIT 1)")) throw new Error("SURVIVOR_REVIEW_PENDING");
  if (first(sql, "SELECT 1 FROM season WHERE state='closed' AND nfl_season_year >= ?", firstWeek.seasonYear)) throw new Error("SURVIVOR_SEASON_YEAR_OUT_OF_ORDER");
  sql.exec("INSERT INTO survivor_season VALUES (?, 1, NULL, ?)", seasonId, now);
  for (const week of slates) snapshotWeek(sql, seasonId, week, now);
  sql.exec("UPDATE survivor_week SET opened_at = ?, miss_floor = ? WHERE season_id = ? AND week = 1", now, now, seasonId);
}

/** Freeze before any status/join mutation at or after kickoff, including when the alarm is late. */
export function freezeSurvivorRoster(sql: SqlStorage, lifecycle: SurvivorLifecycle, slate: PublishedNflWeek | undefined, now: string): void {
  if (lifecycle.frozen_at !== null) return;
  if (!slate || slate.week !== 1 || !matchesStoredWeek(sql, lifecycle.season_id, slate)) throw new Error("NFL_SCHEDULE_UNVERIFIED");
  const seasonId = lifecycle.season_id;
  const stored = new Map(gamesFor(sql, seasonId, 1).map(game => [game.game_id, game]));
  const firstKickoff = slate.games.flatMap(game => {
    const prior = stored.get(game.id)!;
    const terms = currentGameTerms(game, slate, prior, canRestore(prior, game));
    // A successful membership mutation may be the only sampler before clock-derived in_progress.
    rememberPostponement(sql, seasonId, prior, terms);
    return prior.revealed_at ?? observedStart(game, terms, now, false) ?? [];
  }).sort()[0];
  if (firstKickoff === undefined) return;
  sql.exec("INSERT INTO survivor_entry (season_id, member_id) SELECT ?, user_id FROM member WHERE status='active' AND joined_at < ?", seasonId, firstKickoff);
  sql.exec("UPDATE survivor_season SET frozen_at=? WHERE season_id=?", firstKickoff, seasonId);
}

function matchesStoredWeek(sql: SqlStorage, seasonId: string, slate: PublishedNflWeek) {
  const stored = gamesFor(sql, seasonId, slate.week);
  const byId = new Map(slate.games.map(game => [game.id, game]));
  return stored.length === byId.size && stored.length !== 0 && stored.every(row => {
    const game = byId.get(row.game_id);
    return game?.home === row.home_team && game.away === row.away_team && row.revision <= slate.revision;
  });
}

function storeScheduleSnapshot(sql: SqlStorage, seasonId: string, slate: PublishedNflWeek) {
  // Store reviewed publication, not a snapshot of unrelated or subsequent provider data.
  const { games, ...publication } = slate;
  sql.exec("INSERT OR IGNORE INTO survivor_schedule_snapshot VALUES (?, ?, ?, ?)", seasonId, slate.week, slate.revision,
    JSON.stringify({ ...publication, games: games.map(({ provider: _provider, ...game }) => game) }));
}

const reviewedRestoration = (sql: SqlStorage, seasonId: string, game: PublishedNflGame) => first(sql,
  `SELECT id FROM survivor_hold WHERE season_id=? AND game_id=? AND kind='schedule_restoration' AND schedule_revision=?`, seasonId, game.id, game.statusSinceRevision);

function restorationReview(sql: SqlStorage, seasonId: string, slate: PublishedNflWeek, stored: SurvivorGame, game: PublishedNflGame, now: string) {
  if (!restoredBeforeLock(stored, game)) return false;
  // Keep the actual cancellation, including its revision, until the commissioner accepts this restoration.
  if (reviewedRestoration(sql, seasonId, game)) return true;
  if (!weekFor(sql, seasonId, slate.week)?.settled_at) return false;
  storeScheduleSnapshot(sql, seasonId, slate);
  sql.exec(`INSERT INTO survivor_hold (season_id,week,kind,prior_result_id,game_id,created_at,schedule_revision)
    VALUES (?, ?, 'schedule_restoration', ?, ?, ?, ?)`, seasonId, slate.week, stored.result_id, game.id, now, game.statusSinceRevision);
  return true;
}

function writeGameSnapshot(sql: SqlStorage, seasonId: string, game: PublishedNflGame, terms: SurvivorGame, prior: SurvivorGame | undefined, now: string, recordingVoid = false) {
  const reveal = terms.revealed_at ?? observedStart(game, terms, now, recordingVoid);
  const eligible = eligibilityAtLock(game, terms, prior, now);
  // A new pre-lock restriction or a different lock invalidates the prior acceptance as evidence for this deadline.
  const availableLock = terms.pick_available_lock_at === terms.lock_at && (eligible !== null || survivorGameAvailable(terms, now)) ? terms.pick_available_lock_at : null;
  sql.exec(`INSERT INTO survivor_game (season_id, game_id, week, home_team, away_team, kickoff, lock_at, status, revision, provider_event_id, prelock_cancel,
    revealed_at, result_id, postponed_revision, provider_block, lock_eligible, pick_available_lock_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(season_id, game_id) DO UPDATE SET kickoff=excluded.kickoff, lock_at=excluded.lock_at, status=excluded.status, revision=excluded.revision,
    provider_event_id=excluded.provider_event_id, prelock_cancel=excluded.prelock_cancel, revealed_at=excluded.revealed_at, result_id=excluded.result_id,
    postponed_revision=excluded.postponed_revision, provider_block=excluded.provider_block, lock_eligible=excluded.lock_eligible, pick_available_lock_at=excluded.pick_available_lock_at
    WHERE excluded.revision >= survivor_game.revision AND (survivor_game.kickoff IS NOT excluded.kickoff OR survivor_game.lock_at IS NOT excluded.lock_at
    OR survivor_game.status IS NOT excluded.status OR survivor_game.revision IS NOT excluded.revision OR survivor_game.prelock_cancel IS NOT excluded.prelock_cancel
    OR survivor_game.provider_event_id IS NOT excluded.provider_event_id OR survivor_game.revealed_at IS NOT excluded.revealed_at OR survivor_game.result_id IS NOT excluded.result_id
    OR survivor_game.postponed_revision IS NOT excluded.postponed_revision OR survivor_game.provider_block IS NOT excluded.provider_block
    OR survivor_game.lock_eligible IS NOT excluded.lock_eligible OR survivor_game.pick_available_lock_at IS NOT excluded.pick_available_lock_at)`,
  seasonId, game.id, terms.week, game.home, game.away, terms.kickoff, terms.lock_at, terms.status, terms.revision, terms.provider_event_id, terms.prelock_cancel,
  reveal, terms.result_id, terms.postponed_revision, terms.provider_block, eligible, availableLock);
}

function snapshotWeek(sql: SqlStorage, seasonId: string, slate: PublishedNflWeek, now: string, voidGameId?: string, closed = false) {
  const store = gamesFor(sql, seasonId, slate.week);
  if (store.length && !matchesStoredWeek(sql, seasonId, slate)) throw new Error("SURVIVOR_SCHEDULE_CONFLICT");
  if (!closed) {
    sql.exec("INSERT OR IGNORE INTO survivor_week (season_id, week) VALUES (?, ?)", seasonId, slate.week);
    storeScheduleSnapshot(sql, seasonId, slate);
  }
  const stored = new Map(store.map(game => [game.game_id, game]));
  for (const game of slate.games) {
    const prior = stored.get(game.id);
    const restored = prior && restoredBeforeLock(prior, game);
    if (restored && (restorationReview(sql, seasonId, slate, prior, game, now) || facts(game).status !== "scheduled")) {
      // Do not advance the canceled revision or release its binding, but retain new privacy evidence.
      rememberPostponement(sql, seasonId, prior, currentGameTerms(game, slate, prior));
      continue;
    }
    if (closed) continue;
    writeGameSnapshot(sql, seasonId, game, currentGameTerms(game, slate, prior, restored), prior, now, game.id === voidGameId);
  }
}

function settledCancellations(sql: SqlStorage, seasonId: string) {
  return rows<SurvivorGame>(sql, `SELECT g.* FROM survivor_game g JOIN survivor_week w USING (season_id,week)
    WHERE g.season_id=? AND g.prelock_cancel=1 AND w.settled_at IS NOT NULL ORDER BY g.week`, seasonId);
}

export function survivorPickScheduleStart(sql: SqlStorage, seasonId: string, week: number) {
  return settledCancellations(sql, seasonId)[0]?.week ?? week;
}

export function saveSurvivorPick(sql: SqlStorage, command: Extract<PoolCommand, { type: "SaveSurvivorPick" }>, slates: PublishedNflWeek[], now: string) {
  const { actorId, seasonId, week, expectedRevision, teamId, gameId, commandId } = command;
  const lifecycle = survivorLifecycle(sql);
  if (!lifecycle || lifecycle.season_id !== seasonId || lifecycle.state !== "active") throw new Error("SEASON_NOT_ACTIVE");
  const round = weekFor(sql, seasonId, week);
  if (week !== lifecycle.current_week || !round?.opened_at || round.settled_at) throw new Error("SURVIVOR_WEEK_NOT_OPEN");
  if (pending(sql, seasonId).length) throw new Error("SURVIVOR_ON_HOLD");
  const slate = slates.find(slate => slate.week === week);
  if (!slate || !matchesStoredWeek(sql, seasonId, slate)) throw new Error("NFL_SCHEDULE_UNVERIFIED");
  // A calendar restoration can pause this downstream week before the next alarm records its hold.
  for (const settled of settledCancellations(sql, seasonId)) {
    const evidence = slates.find(slate => slate.week === settled.week);
    const game = evidence?.games.find(game => game.id === settled.game_id);
    if (!evidence || evidence.revision < settled.revision || !game) throw new Error("NFL_SCHEDULE_UNVERIFIED");
    if (restoredBeforeLock(settled, game) && !reviewedRestoration(sql, seasonId, game)) throw new Error("SURVIVOR_ON_HOLD");
  }
  if (!lifecycle.frozen_at) freezeSurvivorRoster(sql, lifecycle, slate, now);
  const entry = first<SurvivorEntry>(sql, "SELECT * FROM survivor_entry WHERE season_id=? AND member_id=?", seasonId, actorId);
  if (first(sql, "SELECT 1 FROM survivor_season WHERE season_id=? AND frozen_at IS NOT NULL", seasonId) && !entry) throw new Error("SURVIVOR_NO_ENTRY");
  if (entry?.eliminated_week != null) throw new Error("SURVIVOR_ELIMINATED");
  const previous = first<SurvivorPick>(sql, "SELECT * FROM survivor_pick WHERE season_id=? AND week=? AND member_id=?", seasonId, week, actorId);
  if ((previous?.revision ?? 0) !== expectedRevision) throw new Error("SURVIVOR_REVISION_STALE");
  const game = slate.games.find(item => item.id === gameId);
  if (!game || (game.home !== teamId && game.away !== teamId)) throw new Error("SURVIVOR_INVALID_SELECTION");
  // A provider in-progress observation never permits late acceptance, even before an operator reviews a kickoff change.
  const storedNew = first<SurvivorGame>(sql, "SELECT * FROM survivor_game WHERE season_id=? AND game_id=?", seasonId, gameId)!;
  const newTerms = currentGameTerms(game, slate, storedNew, canRestore(storedNew, game) && !reviewedRestoration(sql, seasonId, game));
  if (newTerms.revealed_at !== null || survivorPickLocked(newTerms.lock_at, now) || newTerms.provider_block === "started") throw new Error("SURVIVOR_PICK_LOCKED");
  if (!survivorGameAvailable(newTerms, now)) throw new Error("SURVIVOR_GAME_UNAVAILABLE");
  if (previous) {
    const old = slate.games.find(item => item.id === previous.game_id)!;
    const stored = first<SurvivorGame>(sql, "SELECT * FROM survivor_game WHERE season_id=? AND game_id=?", seasonId, old.id)!;
    const oldTerms = currentGameTerms(old, slate, stored, canRestore(stored, old) && !reviewedRestoration(sql, seasonId, old));
    const displacedBeforeLock = oldTerms.prelock_cancel || (oldTerms.status === "postponed" && oldTerms.lock_at === null);
    if (oldTerms.revealed_at !== null || (!displacedBeforeLock && (survivorPickLocked(oldTerms.lock_at, now) || oldTerms.provider_block !== null))) throw new Error("SURVIVOR_PICK_LOCKED");
  }
  if (first(sql, "SELECT 1 FROM survivor_grade WHERE season_id=? AND member_id=? AND team_id=? AND grade='win' AND week<?", seasonId, actorId, teamId, week)) throw new Error("SURVIVOR_TEAM_ALREADY_USED");
  const revision = expectedRevision + 1;
  sql.exec(`INSERT INTO survivor_pick VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(season_id,week,member_id) DO UPDATE SET
    revision=excluded.revision, game_id=excluded.game_id, team_id=excluded.team_id, saved_at=excluded.saved_at`, seasonId, week, actorId, revision, gameId, teamId, now);
  sql.exec("INSERT INTO survivor_pick_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?)", seasonId, week, actorId, revision, gameId, teamId, now, commandId);
  if (storedNew.pick_available_lock_at !== newTerms.lock_at) {
    sql.exec("UPDATE survivor_game SET pick_available_lock_at=? WHERE season_id=? AND game_id=?", newTerms.lock_at, seasonId, gameId);
  }
  return { seasonId, week, revision, gameId, teamId, savedAt: now };
}

type GradeRow = { week: number; member_id: string; grade: SurvivorGrade; game_id: string | null; team_id: NflTeamId | null; pick_revision: number | null; result_id: number | null };
type MissCutoff = { week: number; at: string };
const gradeKey = (week: number, member: string) => `${week}:${member}`;
const gradeEqual = (a: GradeRow | undefined, b: GradeRow | undefined) => a?.grade === b?.grade && a?.game_id === b?.game_id && a?.team_id === b?.team_id && a?.pick_revision === b?.pick_revision && a?.result_id === b?.result_id;

/** A selection displaced at or after the replacement cutoff is not a missed submission. */
function displacedPicks(sql: SqlStorage, seasonId: string, candidate?: MissCutoff) {
  return rows<{ week: number; member_id: string }>(sql, `SELECT p.week, p.member_id FROM survivor_pick p JOIN survivor_entry e USING (season_id,member_id)
    JOIN survivor_week w USING (season_id,week) JOIN survivor_game g USING (season_id,game_id) JOIN survivor_result r ON r.id=g.result_id
    WHERE p.season_id=? AND g.prelock_cancel=1
      AND COALESCE(r.cancellation_effective_at,r.observed_at)>=CASE WHEN w.week=? THEN ? ELSE w.missed_at END
      AND p.saved_at<=COALESCE(r.cancellation_effective_at,r.observed_at)`, seasonId, candidate?.week ?? null, candidate?.at ?? null);
}

/** Rebuild only the at-most-18 opened rounds. Incomplete weeks have effective grades, never winners. */
function evaluate(sql: SqlStorage, seasonId: string, excuseReinstated = false, candidate?: MissCutoff) {
  const entries = rows<SurvivorEntry>(sql, "SELECT * FROM survivor_entry WHERE season_id=? ORDER BY member_id", seasonId);
  const weeks = rows<SurvivorWeek>(sql, "SELECT * FROM survivor_week WHERE season_id=? AND opened_at IS NOT NULL ORDER BY week", seasonId);
  const picks = new Map(rows<SurvivorPick>(sql, "SELECT * FROM survivor_pick WHERE season_id=?", seasonId).map(pick => [gradeKey(pick.week, pick.member_id), pick]));
  const games = rows<SurvivorGame & { result_status: SurvivorResult["status"] | null; home_score: number | null; away_score: number | null }>(sql,
    "SELECT g.*, r.status AS result_status, r.home_score, r.away_score FROM survivor_game g LEFT JOIN survivor_result r ON r.id=g.result_id WHERE g.season_id=?", seasonId);
  const gamesById = new Map(games.map(game => [game.game_id, game]));
  const excused = new Set(rows<{ week: number; member_id: string }>(sql, "SELECT week, member_id FROM survivor_excused WHERE season_id=?", seasonId).map(entry => gradeKey(entry.week, entry.member_id)));
  const displaced = displacedPicks(sql, seasonId, candidate);
  const displacedKeys = new Set(displaced.map(pick => gradeKey(pick.week, pick.member_id)));
  const priorMisses = new Set(excuseReinstated ? rows<{ week: number; member_id: string }>(sql,
    `SELECT c.week, c.member_id FROM survivor_cutoff_miss c JOIN survivor_week w USING (season_id,week)
      WHERE c.season_id=? AND c.cutoff_at=w.missed_at
      UNION SELECT week, member_id FROM survivor_grade_history WHERE season_id=? AND grade='miss'`, seasonId, seasonId).map(row => gradeKey(row.week, row.member_id)) : []);
  const newExcuses: { week: number; memberId: string }[] = [];
  const grades = new Map<string, GradeRow>();
  const priorElimination = new Map(entries.map(entry => [entry.member_id, entry.eliminated_week]));
  const eliminated = new Map<string, { week: number; reason: SurvivorElimination }>();
  const used = new Map(entries.map(entry => [entry.member_id, new Set<NflTeamId>()]));
  const rounds = weeks.map(week => {
    // A reviewed correction can invalidate a pick without deleting it or replacing its historical terms.
    for (const entry of eliminated.keys()) {
      const key = gradeKey(week.week, entry);
      const pick = picks.get(key);
      const game = pick && gamesById.get(pick.game_id);
      if (pick && game?.revealed_at && !game.prelock_cancel) grades.set(key, { week: week.week, member_id: entry, grade: "ineligible",
        game_id: pick.game_id, team_id: pick.team_id, pick_revision: pick.revision, result_id: game.result_id });
    }
    const entering = entries.filter(entry => !eliminated.has(entry.member_id)).map(entry => entry.member_id);
    const available = new Map(entering.map(id => [id, new Set(used.get(id))]));
    const cutoff = candidate?.week === week.week ? candidate.at : week.missed_at;
    for (const member of entering) {
      const key = gradeKey(week.week, member);
      const pick = picks.get(key);
      const game = pick && gamesById.get(pick.game_id);
      let grade: SurvivorGrade | null = null;
      const validPick = pick && game && !game.prelock_cancel;
      if (validPick && used.get(member)!.has(pick.team_id) && game.revealed_at !== null) grade = "ineligible";
      else if (validPick && game.result_status && (game.revealed_at !== null || terminal(game.result_status))) grade = gradeSurvivorPick(pick.team_id === game.home_team ? "home" : "away", { status: game.result_status, homeScore: game.home_score, awayScore: game.away_score });
      else if (!validPick && (week.waived || excused.has(key))) grade = "excused";
      else if (!validPick && cutoff && !displacedKeys.has(key)) {
        const wasEliminated = priorElimination.get(member);
        if (excuseReinstated && !priorMisses.has(key) && wasEliminated != null && wasEliminated < week.week) {
          // Apply each excuse before evaluating the next round, without excusing a miss while eligible.
          newExcuses.push({ week: week.week, memberId: member });
          grade = "excused";
        } else grade = "miss";
      }
      if (grade === null) continue;
      if (grade === "win" && validPick) used.get(member)!.add(pick.team_id);
      if (grade === "loss" || grade === "tie" || grade === "miss" || grade === "ineligible") eliminated.set(member, { week: week.week, reason: grade });
      grades.set(key, { week: week.week, member_id: member, grade, game_id: validPick ? pick.game_id : null,
        team_id: validPick ? pick.team_id : null, pick_revision: validPick ? pick.revision : null, result_id: validPick ? game.result_id : null });
    }
    const slate = games.filter(game => game.week === week.week);
    const settled = slate.length !== 0 && slate.every(game => game.result_id !== null) && entering.every(member => grades.has(gradeKey(week.week, member)));
    return { week: week.week, entering, available, settled, winners: survivorWinners(week.week, settled, entering, entering.filter(id => !eliminated.has(id))) };
  });
  return { entries, grades, eliminated, rounds, newExcuses, displaced };
}

function applyGrades(sql: SqlStorage, seasonId: string, evaluation: ReturnType<typeof evaluate>, now: string) {
  const existing = new Map(rows<GradeRow>(sql, "SELECT week, member_id, grade, game_id, team_id, pick_revision, result_id FROM survivor_grade WHERE season_id=?", seasonId).map(grade => [gradeKey(grade.week, grade.member_id), grade]));
  for (const [key, before] of existing) if (!evaluation.grades.has(key)) {
    sql.exec("DELETE FROM survivor_grade WHERE season_id=? AND week=? AND member_id=?", seasonId, before.week, before.member_id);
    sql.exec("INSERT INTO survivor_grade_history (season_id, week, member_id, graded_at) VALUES (?, ?, ?, ?)", seasonId, before.week, before.member_id, now);
  }
  for (const [key, after] of evaluation.grades) if (!gradeEqual(existing.get(key), after)) {
    const values = [seasonId, after.week, after.member_id, after.grade, after.game_id, after.team_id, after.pick_revision, after.result_id] as const;
    sql.exec("INSERT OR REPLACE INTO survivor_grade VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ...values);
    sql.exec("INSERT INTO survivor_grade_history (season_id, week, member_id, grade, game_id, team_id, pick_revision, result_id, graded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ...values, now);
  }
  for (const entry of evaluation.entries) {
    const out = evaluation.eliminated.get(entry.member_id);
    if ((out?.week ?? null) !== entry.eliminated_week || (out?.reason ?? null) !== entry.elimination) sql.exec(
      "UPDATE survivor_entry SET eliminated_week=?, elimination=? WHERE season_id=? AND member_id=?", out?.week ?? null, out?.reason ?? null, seasonId, entry.member_id);
  }
}

function openHold(sql: SqlStorage, seasonId: string, week: number, kind: SurvivorHold["kind"], now: string, result?: SurvivorResultRow, priorResultId: number | null = null) {
  if (first(sql, "SELECT id FROM survivor_hold WHERE season_id=? AND week=? AND kind=? AND resolved_at IS NULL AND evidence_id IS ?", seasonId, week, kind, result?.id ?? null)) return;
  sql.exec("INSERT INTO survivor_hold (season_id,week,kind,evidence_id,prior_result_id,game_id,created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", seasonId, week, kind, result?.id ?? null, priorResultId, result?.game_id ?? null, now);
}

function storeResult(sql: SqlStorage, seasonId: string, gameId: string, version: string, source: SurvivorResultRow["source"], result: SurvivorResult, observedAt: string, cancellationEffectiveAt: string | null = null) {
  const inserted = first<SurvivorResultRow>(sql, `INSERT OR IGNORE INTO survivor_result (season_id,game_id,version,source,status,home_score,away_score,observed_at,cancellation_effective_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, seasonId, gameId, version, source, result.status, result.homeScore, result.awayScore, observedAt, cancellationEffectiveAt);
  // An older backup may lack this column's evidence. Fill it only from the same source version.
  if (!inserted && cancellationEffectiveAt !== null) sql.exec(`UPDATE survivor_result SET cancellation_effective_at=?
    WHERE season_id=? AND game_id=? AND version=? AND cancellation_effective_at IS NULL`, cancellationEffectiveAt, seasonId, gameId, version);
  return inserted;
}

function setResult(sql: SqlStorage, seasonId: string, gameId: string, id: number | null) {
  sql.exec("UPDATE survivor_game SET result_id=? WHERE season_id=? AND game_id=?", id, seasonId, gameId);
}

const lockedLater = (sql: SqlStorage, seasonId: string, week: number, now: string) => rows<{ week: number }>(sql, `SELECT DISTINCT g.week FROM survivor_game g JOIN survivor_week w USING (season_id,week)
  WHERE g.season_id=? AND g.week>? AND g.prelock_cancel=0 AND (g.lock_at<=? OR g.revealed_at IS NOT NULL OR g.provider_block='started')
    AND (w.opened_at IS NOT NULL OR EXISTS (SELECT 1 FROM survivor_pick p WHERE p.season_id=g.season_id AND p.week=g.week AND p.game_id=g.game_id))`, seasonId, week, now).map(row => row.week);

function observeResult(sql: SqlStorage, lifecycle: SurvivorLifecycle, game: SurvivorGame, result: SurvivorResultRow, now: string) {
  const { season_id: seasonId } = lifecycle;
  const applied = game.result_id === null ? undefined : first<SurvivorResultRow>(sql, "SELECT * FROM survivor_result WHERE id=?", game.result_id);
  if (applied && applied.status === result.status && applied.home_score === result.home_score && applied.away_score === result.away_score) return;
  const later = applied ? lockedLater(sql, seasonId, game.week, now) : [];
  const before = later.length ? evaluate(sql, seasonId) : undefined;
  const source = applied?.source;
  setResult(sql, seasonId, game.game_id, result.id);
  const after = before && evaluate(sql, seasonId);
  const affectsEligibility = before && after && later.some(week => {
    const a = before.rounds.find(round => round.week === week)?.available;
    const b = after.rounds.find(round => round.week === week)?.available;
    return JSON.stringify([...(a ?? [])].map(([id, used]) => [id, [...used].sort()])) !== JSON.stringify([...(b ?? [])].map(([id, used]) => [id, [...used].sort()]));
  });
  if (lifecycle.state === "closed" || source === "commissioner" || affectsEligibility || pending(sql, seasonId).some(hold => hold.kind === "correction_review" && hold.game_id === game.game_id)) {
    setResult(sql, seasonId, game.game_id, game.result_id);
    openHold(sql, seasonId, game.week, "correction_review", now, result, game.result_id);
  }
}

function missWindow(games: SurvivorGame[], floor: string, now: string) {
  const possible = games.filter(game => !game.prelock_cancel && (game.lock_at === null || game.lock_at > floor));
  const uncertain = games.some(game => game.prelock_cancel && game.result_id === null) ||
    possible.some(game => game.result_id === null && (game.lock_at === null || (game.status === "postponed" && game.lock_at > now)));
  const cutoffs = [...new Set(possible.flatMap(game => game.lock_at !== null &&
    (game.lock_at <= now ? game.lock_eligible === 1 : survivorGameAvailable(game, now)) ? [game.lock_at] : []))].sort();
  return { uncertain, last: cutoffs.at(-1), cutoffs };
}

const pausesAllWeeks = (hold: SurvivorHold) => hold.kind === "correction_review" || hold.kind === "schedule_restoration";

function reviewStartedAt(sql: SqlStorage, seasonId: string, holds: SurvivorHold[]) {
  let start = holds.filter(pausesAllWeeks).map(hold => hold.created_at).sort()[0];
  // A resolved review can be the start of the same uninterrupted submission pause.
  for (const review of rows<{ created_at: string; resolved_at: string }>(sql, `SELECT created_at, resolved_at FROM survivor_hold
    WHERE season_id=? AND kind IN ('correction_review','schedule_restoration') AND created_at<resolved_at ORDER BY created_at DESC`, seasonId)) {
    if (review.created_at < start && review.resolved_at >= start) start = review.created_at;
  }
  return start;
}

function recordCutoffAbsences(sql: SqlStorage, seasonId: string, cutoff: MissCutoff) {
  for (const grade of evaluate(sql, seasonId, false, cutoff).grades.values()) if (grade.week === cutoff.week && grade.grade === "miss") {
    sql.exec("INSERT OR IGNORE INTO survivor_cutoff_miss VALUES (?, ?, ?, ?)", seasonId, cutoff.week, grade.member_id, cutoff.at);
  }
}

function captureMissCutoff(sql: SqlStorage, lifecycle: SurvivorLifecycle, current: SurvivorWeek, games: SurvivorGame[], holds: SurvivorHold[], now: string, beforeReview = false) {
  const seasonId = lifecycle.season_id;
  if (lifecycle.state !== "active" || current.settled_at || current.missed_at || current.waived || holds.some(hold => !pausesAllWeeks(hold) && hold.week === current.week)) return;
  const { uncertain, last, cutoffs } = missWindow(games, current.miss_floor ?? current.opened_at ?? now, now);
  const underReview = holds.some(pausesAllWeeks);
  const through = underReview ? reviewStartedAt(sql, seasonId, holds) : now;
  if (!uncertain && last && last <= through) {
    sql.exec("UPDATE survivor_week SET missed_at=? WHERE season_id=? AND week=?", last, seasonId, current.week);
    recordCutoffAbsences(sql, seasonId, { week: current.week, at: last });
  } else if (beforeReview) {
    // Preserve eligibility under the outgoing results, without declaring a cutoff while a later option is unresolved.
    for (const at of cutoffs) if (at <= through) recordCutoffAbsences(sql, seasonId, { week: current.week, at });
  }
  if (!uncertain && !last && !underReview) {
    const submitted = new Set(rows<{ member_id: string }>(sql, `SELECT p.member_id FROM survivor_pick p JOIN survivor_game g USING (season_id,game_id)
      WHERE p.season_id=? AND p.week=? AND g.prelock_cancel=0`, seasonId, current.week).map(row => row.member_id));
    const entering = evaluate(sql, seasonId).rounds.at(-1)?.entering ?? [];
    if (!lifecycle.frozen_at || entering.some(id => !submitted.has(id))) openHold(sql, seasonId, current.week, "no_eligible_games", now);
  }
}

/** Advance one round, with no provider work inside the transaction. */
export function advanceSurvivor(sql: SqlStorage, lifecycle: SurvivorLifecycle, now: string, reviewCommandId?: string): boolean {
  const seasonId = lifecycle.season_id;
  const current = weekFor(sql, seasonId, lifecycle.current_week)!;
  const next = weekFor(sql, seasonId, current.week + 1);
  const nextGames = next ? gamesFor(sql, seasonId, next.week) : [];
  const nextFirst = nextGames.filter(game => !game.prelock_cancel).flatMap(game => game.lock_at ?? []).sort()[0];
  const games = gamesFor(sql, seasonId, current.week);
  captureMissCutoff(sql, lifecycle, current, games, pending(sql, seasonId), now);
  let holds = pending(sql, seasonId);
  if ((!reviewCommandId && lifecycle.state === "closed") || holds.some(pausesAllWeeks)) return false;
  const computed = evaluate(sql, seasonId, Boolean(reviewCommandId));
  if (reviewCommandId) for (const { week, memberId } of computed.newExcuses) {
    sql.exec("INSERT OR IGNORE INTO survivor_excused VALUES (?, ?, ?, ?)", seasonId, week, memberId, reviewCommandId);
  }
  const round = computed.rounds.at(-1);
  if (lifecycle.state === "active" && !current.settled_at && round && !holds.some(hold => hold.week === current.week)) {
    const entering = new Set(round.entering);
    if (computed.displaced.some(pick => pick.week === current.week && entering.has(pick.member_id) && !computed.grades.has(gradeKey(pick.week, pick.member_id)))) {
      openHold(sql, seasonId, current.week, "no_eligible_games", now);
      holds = pending(sql, seasonId);
    }
  }
  // A correction may finish a preceding round before any downstream lock. Withdraw the unplayed
  // round, never its saved revisions, and grade only the weeks actually used to decide the contest.
  const priorWinner = computed.rounds.slice(0, -1).find(earlier => earlier.winners.length && lockedLater(sql, seasonId, earlier.week, now).length === 0);
  if (priorWinner) {
    sql.exec("UPDATE survivor_week SET opened_at=NULL, settled_at=NULL WHERE season_id=? AND week>?", seasonId, priorWinner.week);
    sql.exec("UPDATE survivor_season SET current_week=? WHERE season_id=?", priorWinner.week, seasonId);
    applyGrades(sql, seasonId, evaluate(sql, seasonId), now);
  } else applyGrades(sql, seasonId, computed, now);
  if (!round || !lifecycle.frozen_at) return false;
  if (lifecycle.state === "active" && next && !next.opened_at && !current.settled_at && nextFirst && nextFirst <= now && !round.winners.length) {
    openHold(sql, seasonId, next.week, "delayed_results", now);
  }
  if (!priorWinner && (!round.settled || holds.some(hold => hold.week === current.week))) return false;
  if (!priorWinner && !current.settled_at) sql.exec("UPDATE survivor_week SET settled_at=? WHERE season_id=? AND week=?", now, seasonId, current.week);
  const winnerRound = priorWinner ?? (round.entering.length === 0 ? computed.rounds.slice(0, -1).reverse().find(earlier => earlier.winners.length) : undefined) ?? round;
  if (winnerRound.winners.length || (round.week === SURVIVOR_LAST_WEEK && round.entering.length === 0)) {
    const winners = new Set(winnerRound.winners);
    for (const entry of computed.entries) if (Boolean(entry.winner) !== winners.has(entry.member_id)) sql.exec("UPDATE survivor_entry SET winner=? WHERE season_id=? AND member_id=?", winners.has(entry.member_id) ? 1 : 0, seasonId, entry.member_id);
    if (lifecycle.state === "closed") return false;
    sql.exec("UPDATE season SET state='closed', closed_at=?, close_reason='survivor_settled' WHERE id=?", now, seasonId);
    sql.exec("UPDATE pool SET active_season_id=NULL WHERE active_season_id=?", seasonId);
    return true;
  }
  if (lifecycle.state === "closed") {
    sql.exec("UPDATE survivor_entry SET winner=0 WHERE season_id=? AND winner=1", seasonId);
    sql.exec("UPDATE season SET state='active', closed_at=NULL, close_reason=NULL WHERE id=?", seasonId);
    sql.exec("UPDATE pool SET active_season_id=?", seasonId);
  }
  if (!next || next.opened_at || !nextGames.length) return lifecycle.state === "closed";
  if (!pending(sql, seasonId).length) {
    if (nextFirst && nextFirst <= now && !first(sql, "SELECT 1 FROM survivor_hold WHERE season_id=? AND week=? AND kind='delayed_results' AND resolved_at IS NOT NULL", seasonId, next.week)) {
      openHold(sql, seasonId, next.week, "delayed_results", now);
    } else if (nextGames.every(game => terminal(game.status) || (game.kickoff !== null && game.lock_at !== null))) {
      const future = nextGames.some(game => survivorGameAvailable(game, now));
      if (future || next.waived) {
        sql.exec("UPDATE survivor_week SET opened_at=?, miss_floor=? WHERE season_id=? AND week=?", now, now, seasonId, next.week);
        sql.exec("UPDATE survivor_season SET current_week=? WHERE season_id=?", next.week, seasonId);
      } else openHold(sql, seasonId, next.week, "no_eligible_games", now);
    }
  }
  return lifecycle.state === "closed";
}

/** Alarms sample exact current/next slates and carry terminal evidence for earlier rounds in the same season. */
export function applySurvivorObservations(sql: SqlStorage, lifecycle: SurvivorLifecycle, slates: PublishedNflWeek[], results: FinalResultVersion[], now: string): boolean {
  const seasonId = lifecycle.season_id;
  const newest = slates[0]?.revision;
  const local = first<{ revision: number | null }>(sql, "SELECT MAX(revision) AS revision FROM survivor_game WHERE season_id=?", seasonId)?.revision;
  if (!newest || (local != null && newest < local)) return false;
  for (const slate of slates) snapshotWeek(sql, seasonId, slate, now, undefined, lifecycle.state === "closed");
  if (lifecycle.state === "active" && !lifecycle.frozen_at) freezeSurvivorRoster(sql, lifecycle, slates.find(slate => slate.week === 1), now);
  const actual = survivorLifecycle(sql)!;
  const games = new Map(rows<SurvivorGame>(sql, "SELECT * FROM survivor_game WHERE season_id=?", seasonId).map(game => [game.game_id, game]));
  const versions = new Map(results.map(result => [result.eventId, result]));
  for (const slate of slates) for (const source of slate.games) {
    const game = games.get(source.id);
    if (!game) continue;
    const { status, provider, prelockCancel, cancelledAt } = facts(source);
    const observed = source.providerEventId && versions.get(source.providerEventId);
    let evidence: SurvivorResultRow | undefined;
    if (terminal(source.status) && (prelockCancel || (game.lock_at !== null && game.lock_at <= now))) {
      // The same reviewed void across revisions is one observation; an unrelated mapping update cannot regrade it.
      const last = first<SurvivorResultRow>(sql, "SELECT * FROM survivor_result WHERE season_id=? AND game_id=? ORDER BY id DESC LIMIT 1", seasonId, game.game_id);
      if (last?.source !== "schedule" || last.status !== status || last.observed_at !== source.statusSince) {
        evidence = storeResult(sql, seasonId, game.game_id, `schedule:${slate.revision}:${status}`, "schedule", { status: source.status, homeScore: null, awayScore: null }, source.statusSince, cancelledAt);
      }
    } else if (observed && provider && observed.correctionVersion === provider.correctionVersion && observed.status === provider.status &&
      observed.league === "nfl" && observed.postseason === false && provider.finalizedAt !== null && provider.observedAt <= now &&
      (prelockCancel || (terminal(observed.status) && game.lock_at !== null && game.lock_at <= now) || (game.kickoff !== null && game.kickoff <= now && game.revealed_at !== null)) &&
      gradeSurvivorPick("home", observed) !== null) {
      evidence = storeResult(sql, seasonId, game.game_id, `provider:${observed.eventId}:${observed.correctionVersion}`, "provider", observed, provider.observedAt, cancelledAt);
    }
    if (evidence) observeResult(sql, actual, game, evidence, now);
  }
  return advanceSurvivor(sql, actual, now);
}

/** Adjudication never writes a pick. A held game can be decided only with explicit, attributed evidence. */
export function resolveSurvivorHold(sql: SqlStorage, command: Extract<PoolCommand, { type: "ResolveSurvivorHold" }>, slates: PublishedNflWeek[], now: string): boolean {
  const { seasonId, actorId, resolution, commandId } = command;
  const lifecycle = survivorLifecycle(sql);
  if (!lifecycle || lifecycle.season_id !== seasonId) throw new Error("SURVIVOR_SEASON_IMMUTABLE");
  let reopenedSeason = false;
  const localRevision = first<{ revision: number | null }>(sql, "SELECT MAX(revision) AS revision FROM survivor_game WHERE season_id=?", seasonId)?.revision;
  const lastWeek = Math.min(SURVIVOR_LAST_WEEK, lifecycle.current_week + 1);
  // Do not use older evidence if an alarm or another command refreshed the pool during the D1 read.
  if (slates.length !== lastWeek || slates.some((slate, index) => slate.week !== index + 1 || slate.seasonYear !== lifecycle.nfl_season_year || (localRevision != null && slate.revision < localRevision))) {
    throw new Error("NFL_SCHEDULE_UNVERIFIED");
  }
  const voidGameId = resolution.action === "record_result" && terminal(resolution.result.status) ? resolution.gameId : undefined;
  for (const slate of slates) snapshotWeek(sql, seasonId, slate, now, voidGameId, lifecycle.state === "closed");
  const holds = pending(sql, seasonId);
  const current = weekFor(sql, seasonId, lifecycle.current_week)!;
  if (holds.some(pausesAllWeeks) || resolution.action === "record_result") {
    captureMissCutoff(sql, lifecycle, current, gamesFor(sql, seasonId, current.week), holds, now, true);
  }
  let review = false;
  if (resolution.action === "record_result") {
    const game = first<SurvivorGame>(sql, "SELECT * FROM survivor_game WHERE season_id=? AND game_id=?", seasonId, resolution.gameId);
    if (!game || game.lock_at === null || game.lock_at > now || game.week > lifecycle.current_week || game.prelock_cancel) throw new Error("SURVIVOR_GAME_NOT_LOCKED");
    if (slates[game.week - 1]?.games.find(source => source.id === game.game_id)?.provider.state === "conflict") throw new Error("SURVIVOR_SCHEDULE_CONFLICT");
    if (resolution.result.status === "final" && game.revealed_at === null) throw new Error("SURVIVOR_GAME_NOT_STARTED");
    if (game.result_id !== resolution.expectedResultId) throw new Error("SURVIVOR_RESULT_STALE");
    if (holds.some(hold => hold.kind === "correction_review" && hold.game_id === game.game_id)) throw new Error("SURVIVOR_REVIEW_PENDING");
    const result = storeResult(sql, seasonId, game.game_id, `commissioner:${commandId}`, "commissioner", resolution.result, now, terminal(resolution.result.status) ? now : null)!;
    setResult(sql, seasonId, game.game_id, result.id);
    sql.exec("INSERT INTO survivor_hold (season_id,week,kind,evidence_id,prior_result_id,game_id,created_at,resolved_at,actor_id,disposition,reason,command_id) VALUES (?, ?, 'correction_review', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      seasonId, game.week, result.id, game.result_id, game.game_id, now, now, actorId, resolution.action, resolution.reason, commandId);
    review = true;
  } else {
    const hold = holds.find(row => row.id === resolution.holdId);
    if (!hold) throw new Error("SURVIVOR_HOLD_STALE");
    if (hold.kind === "correction_review" && (resolution.action === "apply_correction" || resolution.action === "keep_result")) {
      if (resolution.action === "apply_correction") {
        const latest = first<{ id: number }>(sql, "SELECT id FROM survivor_result WHERE season_id=? AND game_id=? ORDER BY id DESC LIMIT 1", seasonId, hold.game_id);
        if (latest?.id !== hold.evidence_id) throw new Error("SURVIVOR_RESULT_STALE");
        setResult(sql, seasonId, hold.game_id!, hold.evidence_id);
      }
      review = true;
      // Resolving the newest review subsumes earlier evidence, without deleting any proposed result.
      sql.exec(`UPDATE survivor_hold SET resolved_at=?, actor_id=?, disposition='superseded', reason=?, command_id=?
        WHERE season_id=? AND game_id=? AND kind='correction_review' AND id<? AND resolved_at IS NULL`, now, actorId, resolution.reason, commandId, seasonId, hold.game_id, hold.id);
    } else if (hold.kind === "schedule_restoration" && (resolution.action === "apply_correction" || resolution.action === "keep_result")) {
      if (resolution.action === "apply_correction") {
        const slate = slates[hold.week - 1];
        const incoming = slate.games.find(game => game.id === hold.game_id);
        const stored = gamesFor(sql, seasonId, hold.week).find(game => game.game_id === hold.game_id);
        if (!incoming || !stored || hold.prior_result_id !== stored.result_id || hold.schedule_revision !== incoming.statusSinceRevision || !restoredBeforeLock(stored, incoming)) throw new Error("SURVIVOR_RESULT_STALE");
        if (lockedLater(sql, seasonId, hold.week, now).length) throw new Error("SURVIVOR_RESTORATION_DOWNSTREAM_LOCKED");
        if (incoming.provider.state === "conflict" || facts(incoming).status !== "scheduled") throw new Error("SURVIVOR_SCHEDULE_CONFLICT");
        writeGameSnapshot(sql, seasonId, incoming, currentGameTerms(incoming, slate, stored, true), stored, now);
        sql.exec("UPDATE survivor_week SET settled_at=NULL WHERE season_id=? AND week=?", seasonId, hold.week);
        // Unplayed later rounds can open again through ordinary advancement. Their picks and grade history are not deleted.
        const rewindTo = Math.min(lifecycle.current_week, hold.week);
        sql.exec("UPDATE survivor_week SET opened_at=NULL, settled_at=NULL, missed_at=NULL, miss_floor=NULL WHERE season_id=? AND week>?", seasonId, rewindTo);
        sql.exec("UPDATE survivor_season SET current_week=? WHERE season_id=?", rewindTo, seasonId);
        if (lifecycle.state === "closed") {
          sql.exec("UPDATE survivor_entry SET winner=0 WHERE season_id=? AND winner=1", seasonId);
          sql.exec("UPDATE season SET state='active', closed_at=NULL, close_reason=NULL WHERE id=?", seasonId);
          sql.exec("UPDATE pool SET active_season_id=?", seasonId);
          reopenedSeason = true;
        }
      }
      sql.exec(`UPDATE survivor_hold SET resolved_at=?, actor_id=?, disposition='superseded', reason=?, command_id=?
        WHERE season_id=? AND game_id=? AND kind='schedule_restoration' AND id<? AND resolved_at IS NULL`, now, actorId, resolution.reason, commandId, seasonId, hold.game_id, hold.id);
      review = true;
    } else if (hold.kind === "delayed_results" && resolution.action === "acknowledge_delay") {
      if (!weekFor(sql, seasonId, hold.week - 1)?.settled_at || holds.some(pausesAllWeeks)) throw new Error("SURVIVOR_RESULTS_UNRESOLVED");
    } else if (hold.kind === "no_eligible_games" && (resolution.action === "waive_misses" || resolution.action === "resume_week")) {
      const future = gamesFor(sql, seasonId, hold.week).some(game => survivorGameAvailable(game, now));
      if (resolution.action === "resume_week") {
        if (!future) throw new Error("SURVIVOR_NO_ELIGIBLE_GAMES");
        sql.exec("UPDATE survivor_week SET miss_floor=?, missed_at=NULL WHERE season_id=? AND week=?", now, seasonId, hold.week);
      } else {
        if (future) throw new Error("SURVIVOR_GAMES_AVAILABLE");
        if (!lifecycle.frozen_at) throw new Error("SURVIVOR_ROSTER_NOT_FROZEN");
        if (weekFor(sql, seasonId, hold.week)?.missed_at) {
          for (const pick of displacedPicks(sql, seasonId)) if (pick.week === hold.week) {
            sql.exec("INSERT OR IGNORE INTO survivor_excused VALUES (?, ?, ?, ?)", seasonId, hold.week, pick.member_id, commandId);
          }
        } else sql.exec("UPDATE survivor_week SET waived=1 WHERE season_id=? AND week=?", seasonId, hold.week);
      }
    } else throw new Error("SURVIVOR_INVALID_RESOLUTION");
    sql.exec("UPDATE survivor_hold SET resolved_at=?, actor_id=?, disposition=?, reason=?, command_id=? WHERE id=?", now, actorId, resolution.action, resolution.reason, commandId, hold.id);
  }
  const updated = survivorLifecycle(sql)!;
  const pendingReview = pending(sql, seasonId).some(pausesAllWeeks);
  if (holds.some(pausesAllWeeks) && !pendingReview) {
    const week = weekFor(sql, seasonId, updated.current_week)!;
    if (!week.settled_at && !week.missed_at) {
      const { last } = missWindow(gamesFor(sql, seasonId, week.week), week.miss_floor ?? week.opened_at ?? now, now);
      if (last && last > reviewStartedAt(sql, seasonId, holds)) {
        sql.exec("UPDATE survivor_week SET miss_floor=? WHERE season_id=? AND week=?", now, seasonId, week.week);
      }
    }
  }
  const advanced = advanceSurvivor(sql, updated, now, review ? commandId : undefined);
  return reopenedSeason || advanced;
}
