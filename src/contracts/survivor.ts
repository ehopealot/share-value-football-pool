import { z } from "zod";
import { canonicalIntegerText } from "./commands";
import { nflGameId, nflScheduleStatus, nflTeamId, nflWeekNumber } from "../odds/nfl-schedule";

const id = z.string().min(1).max(128);
const time = z.string().datetime();
const sequence = z.number().int().positive().safe();
const score = z.number().int().nonnegative().safe();
const reason = z.string().trim().min(1).max(500);
export const survivorPickTerms = z.object({ gameId: nflGameId, teamId: nflTeamId, expectedRevision: z.number().int().nonnegative().safe() });
export const saveSurvivorPickRequest = survivorPickTerms.extend({ idempotencyKey: id }).strict();
export const survivorGameResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("final"), homeScore: score, awayScore: score }).strict(),
  z.object({ status: z.enum(["cancelled", "no_contest"]), homeScore: z.null(), awayScore: z.null() }).strict()
]);
export const survivorResolution = z.discriminatedUnion("action", [
  z.object({ action: z.literal("record_result"), gameId: nflGameId, expectedResultId: sequence.nullable(), result: survivorGameResult, reason }).strict(),
  z.object({ action: z.enum(["apply_correction", "keep_result", "acknowledge_delay", "waive_misses", "resume_week"]), holdId: sequence, reason }).strict()
]);
export const survivorResolutionRequest = z.object({ idempotencyKey: id, resolution: survivorResolution }).strict();
export const survivorGrade = z.enum(["win", "loss", "tie", "void", "miss", "ineligible", "excused"]);
const elimination = z.enum(["loss", "tie", "miss", "ineligible"]);
const resultEvidence = z.object({ id: sequence, version: z.string(), source: z.enum(["provider", "schedule", "commissioner"]), result: survivorGameResult, observedAt: time }).strict();
const hold = z.object({
  id: sequence, week: nflWeekNumber, kind: z.enum(["delayed_results", "correction_review", "schedule_restoration", "no_eligible_games"]), gameId: nflGameId.nullable(),
  scheduleRevision: sequence.optional(),
  proposedResult: resultEvidence.nullable(), priorResult: resultEvidence.nullable(), createdAt: time, resolvedAt: time.nullable(), actorId: id.nullable(),
  disposition: z.string().nullable(), reason: reason.nullable()
}).strict();
const pick = z.object({ memberId: id, gameId: nflGameId, teamId: nflTeamId, savedAt: time, grade: survivorGrade.nullable() }).strict();
const ownPick = pick.extend({ revision: sequence, editable: z.boolean(), needsReplacement: z.boolean() }).strict();
export const SurvivorPickSaved = z.object({ commandVersion: canonicalIntegerText, seasonId: id, week: nflWeekNumber, gameId: nflGameId, teamId: nflTeamId, revision: sequence, savedAt: time }).strict();
export const SurvivorResolutionApplied = z.object({ commandVersion: canonicalIntegerText, seasonId: id }).strict();
const summary = z.object({
  seasonId: id, state: z.enum(["draft", "active", "closed"]), currentWeek: nflWeekNumber.nullable(), rosterFrozenAt: time.nullable(),
  weeks: z.array(z.object({ week: nflWeekNumber, openedAt: time.nullable(), settledAt: time.nullable() }).strict()),
  activeCount: z.number().int().nonnegative(), holds: z.array(hold),
  standings: z.array(z.object({ memberId: id, displayName: z.string(), status: z.enum(["alive", "eliminated", "winner"]), rank: sequence.nullable(),
    eliminatedWeek: nflWeekNumber.nullable(), elimination: elimination.nullable() }).strict())
}).strict();
const weekView = z.object({
  week: nflWeekNumber, openedAt: time.nullable(), settledAt: time.nullable(), missedAt: time.nullable(), missesWaived: z.boolean(),
  scheduleRevision: sequence.nullable(), nextLockAt: time.nullable(),
  games: z.array(z.object({ gameId: nflGameId, homeTeamId: nflTeamId, awayTeamId: nflTeamId, homeTeamName: z.string(), awayTeamName: z.string(),
    kickoff: time.nullable(), lockAt: time.nullable(), status: nflScheduleStatus, available: z.boolean(), result: resultEvidence.nullable() }).strict()),
  picks: z.array(pick),
  withoutPick: z.array(z.object({ memberId: id, grade: z.enum(["miss", "excused"]) }).strict())
}).strict();
export const ReadSurvivorSeason = summary.extend({ commandVersion: canonicalIntegerText }).strict();
export const ReadSurvivorWeek = ReadSurvivorSeason.extend({
  slate: weekView, asOf: time, timeZone: z.literal("America/Los_Angeles"),
  viewer: z.object({ eligible: z.boolean(), canSubmit: z.boolean(), usedTeamIds: z.array(nflTeamId), pick: ownPick.nullable() }).strict()
}).strict();
export const SurvivorAuditExport = ReadSurvivorSeason.extend({
  format: z.literal("survivor-audit-v1"), asOf: time, slates: z.array(weekView),
  results: z.array(z.object({ gameId: nflGameId, evidence: resultEvidence }).strict()),
  gradeHistory: z.array(z.object({ week: nflWeekNumber, memberId: id, grade: survivorGrade, gameId: nflGameId.nullable(),
    teamId: nflTeamId.nullable(), resultId: sequence.nullable(), gradedAt: time }).strict()),
  annotations: z.array(z.object({ authorDisplayName: z.string(), text: z.string(), createdAt: time }).strict())
}).strict();
export type ReadSurvivorSeason = z.infer<typeof ReadSurvivorSeason>;
export type ReadSurvivorWeek = z.infer<typeof ReadSurvivorWeek>;
export type SurvivorAuditExport = z.infer<typeof SurvivorAuditExport>;
