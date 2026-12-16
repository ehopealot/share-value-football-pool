import type { PoolType } from "../contracts/commands";
import { PoolCreationOptions } from "../contracts/http";
import { ReadSurvivorSeason, ReadSurvivorWeek, SurvivorPickSaved, SurvivorResolutionApplied, type saveSurvivorPickRequest, type survivorResolutionRequest } from "../contracts/survivor";
import { auditExportResponse, OddsBoardResponse, EspnMatchupResponse, EspnBoxScoreResponse, PoolExposureResponse, ReadPoolView, ReadSurvivorPoolView, ReadStandings, ReadActivity, ReadMyWagers, ReadSeasonHistory, ReadMessageBoardResponse, MessageBoardMutationResponse, MessageBoardPostResponse, shareOrderQuoteSnapshot, straightWagerQuoteSnapshot, teaserWagerQuoteSnapshot, parlayWagerQuoteSnapshot, straightWagerPlacementRequest, teaserWagerPlacementRequest, parlayWagerPlacementRequest, straightWagerQuoteRequest, teaserWagerQuoteRequest, parlayWagerQuoteRequest, shareOrderQuoteRequest, executeShareOrderRequest, type AuditExportResponse, type OddsBoardResponse as OddsBoardResponseType, type EspnMatchupResponse as EspnMatchupResponseType, type EspnBoxScoreResponse as EspnBoxScoreResponseType, type PoolExposureResponse as PoolExposureResponseType, type ReadPoolView as ReadPoolViewType, type ReadStandings as ReadStandingsType, type ReadActivity as ReadActivityType, type ReadMyWagers as ReadMyWagersType, type ReadSeasonHistory as ReadSeasonHistoryType } from "../contracts/http";
import { z } from "zod";
import { BETTING_CLOSED_MESSAGE } from "../domain/betting-week";

export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly details: Record<string, unknown> = {}) { super(code); }
}

export type CommandOutcome = "stale" | "retryable" | "terminal";

/** Browser confirmation recovery taxonomy. Transport and availability failures must replay the frozen command. */
export const commandOutcome = (error: unknown): CommandOutcome => {
  if (!(error instanceof ApiError) || error.status >= 500) return "retryable";
  if (error.code === "LINE_CHANGED" || error.code === "ORDER_QUOTE_STALE") return "stale";
  if (["POOL_NOT_AVAILABLE", "POOL_UNAVAILABLE", "RECENT_AUTH_REQUIRED", "RATE_LIMITED"].includes(error.code)) return "retryable";
  return "terminal";
};

const wagerPlacementStatusChecksAtMs = [2_000, 10_000] as const;
type WagerPlacementRetryOptions = { sleep?: (milliseconds: number) => Promise<void>; now?: () => number };
const sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
/** Replays only an ambiguous frozen wager placement at +2s and +10s before handing control back to its UI. */
export async function retryWagerPlacement<T>(place: () => Promise<T>, options: WagerPlacementRetryOptions = {}): Promise<T> {
  try { return await place(); }
  catch (firstError) {
    if (commandOutcome(firstError) !== "retryable") throw firstError;
    const now = options.now ?? Date.now;
    const startedAt = now();
    const wait = options.sleep ?? sleep;
    let latestError = firstError;
    for (const retryAt of wagerPlacementStatusChecksAtMs) {
      await wait(Math.max(0, retryAt - (now() - startedAt)));
      try { return await place(); }
      catch (error) {
        if (commandOutcome(error) !== "retryable") throw error;
        latestError = error;
      }
    }
    throw latestError;
  }
}

type ExposureDetails = { numeratorMicros: string; denominator: string };
type SideExposureDetails = { eventId: string; market: string; selection: string; existingExposure: ExposureDetails; proposedExposure: ExposureDetails; resultingExposure: ExposureDetails };
const exposureDetails = (value: unknown): ExposureDetails | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const exposure = value as Record<string, unknown>;
  return typeof exposure.numeratorMicros === "string" && /^\d+$/.test(exposure.numeratorMicros) && typeof exposure.denominator === "string" && /^[1-9]\d*$/.test(exposure.denominator) ? { numeratorMicros: exposure.numeratorMicros, denominator: exposure.denominator } : undefined;
};
const sideExposureDetails = (value: unknown): SideExposureDetails | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const side = value as Record<string, unknown>;
  const existingExposure = exposureDetails(side.existingExposure);
  const proposedExposure = exposureDetails(side.proposedExposure);
  const resultingExposure = exposureDetails(side.resultingExposure);
  return typeof side.eventId === "string" && side.eventId.length > 0 && typeof side.market === "string" && side.market.length > 0 && typeof side.selection === "string" && side.selection.length > 0 && existingExposure && proposedExposure && resultingExposure ? { eventId: side.eventId, market: side.market, selection: side.selection, existingExposure, proposedExposure, resultingExposure } : undefined;
};
const contractValidMarketSelection = (market: string, selection: string) =>
  (market === "spread" || market === "moneyline") ? selection === "home" || selection === "away" : market === "total" && (selection === "over" || selection === "under");
const exposureExceedsMax = (side: SideExposureDetails, maxSideBetMicros: bigint) => {
  const existingNumerator = BigInt(side.existingExposure.numeratorMicros);
  const existingDenominator = BigInt(side.existingExposure.denominator);
  const proposedNumerator = BigInt(side.proposedExposure.numeratorMicros);
  const proposedDenominator = BigInt(side.proposedExposure.denominator);
  const resultingNumerator = BigInt(side.resultingExposure.numeratorMicros);
  const resultingDenominator = BigInt(side.resultingExposure.denominator);
  return (existingNumerator * proposedDenominator + proposedNumerator * existingDenominator) * resultingDenominator === resultingNumerator * existingDenominator * proposedDenominator
    && resultingNumerator > maxSideBetMicros * resultingDenominator;
};
const exposureShares = (exposure: ExposureDetails): string => {
  const numerator = BigInt(exposure.numeratorMicros);
  const denominator = BigInt(exposure.denominator);
  const microsPerShare = 1_000_000n;
  if (numerator % microsPerShare !== 0n) return `${numerator}/${denominator} micros`;
  const shares = numerator / microsPerShare;
  if (denominator === 1n) return `${shares} share${shares === 1n ? "" : "s"}`;
  return `${shares}/${denominator} shares`;
};
export const sideExposureLimitMessage = (error: unknown): string | undefined => {
  if (!(error instanceof ApiError) || error.code !== "SIDE_BET_LIMIT" || !Array.isArray(error.details.sideExposures)) return undefined;
  const sides: SideExposureDetails[] = [];
  for (const value of error.details.sideExposures) {
    const side = sideExposureDetails(value);
    if (!side || !contractValidMarketSelection(side.market, side.selection)) return undefined;
    sides.push(side);
  }
  const maxSideBetMicros = typeof error.details.maxSideBetMicros === "string" && /^\d+$/.test(error.details.maxSideBetMicros) ? BigInt(error.details.maxSideBetMicros) : undefined;
  if (!maxSideBetMicros || sides.length === 0 || sides.some((side) => !exposureExceedsMax(side, maxSideBetMicros))) return undefined;
  const max = `${maxSideBetMicros / 1_000_000n}-share`;
  return sides.map((side) => `Side (eventId: ${side.eventId}, market: ${side.market}, selection: ${side.selection}): Your current exposure is ${exposureShares(side.existingExposure)}. This bet adds ${exposureShares(side.proposedExposure)}, for ${exposureShares(side.resultingExposure)}—over your ${max} limit.`).join(" ");
};

export const errorMessage = (error: unknown) => {
  if (!(error instanceof ApiError)) return "Service unavailable.";
  const messages: Record<string, string> = { BETTING_CLOSED: BETTING_CLOSED_MESSAGE, LINE_CHANGED: "Line changed.", SUSPENDED: "Pool access suspended.", INSUFFICIENT_SHARES: "Not enough shares.", SIDE_BET_LIMIT: "Side bet limit reached.", WHOLE_SHARE_RISK_REQUIRED: "Whole shares required.", MARKET_STALE: "Odds are stale.", MARKET_UNAVAILABLE: "Market unavailable.", MARKET_LOCKED: "Event has started.", WAGER_NOT_STARTED: "Wager has not started.", SEASON_CLOSED: "Season is closed.", SEASON_NOT_ACTIVE: "No active season.", SEASON_NOT_CLOSED: "Season is not closed.", ORDER_QUOTE_STALE: "Share price changed.", ORDER_REVERSAL_INSUFFICIENT_AVAILABLE_SHARES: "Not enough shares to reverse this order.", RECENT_AUTH_REQUIRED: "Sign in again.", IDEMPOTENCY_CONFLICT: "Duplicate request.", MESSAGE_BOARD_POST_NOT_FOUND: "That post is no longer available.", MESSAGE_BOARD_REPLY_NOT_ALLOWED: "Replies can only be added to a top-level post.", REQUEST_FAILED: "Service unavailable.", POOL_NOT_AVAILABLE: "Pool unavailable.", POOL_UNAVAILABLE: "Pool unavailable." };
  return sideExposureLimitMessage(error) ?? messages[error.code] ?? `Request failed: ${error.code}.`;
};

const survivorErrors: Record<string, string> = {
  UNAUTHENTICATED: "Sign in to access this pool.",
  FORBIDDEN: "You do not have access to this pool or action.",
  SEASON_NOT_FOUND: "This season is not available.",
  SEASON_NOT_ACTIVE: "This season is no longer active.",
  SEASON_NOT_DRAFT: "This season is no longer a draft.",
  NFL_SCHEDULE_UNVERIFIED: "The reviewed NFL schedule is not ready for this action. Try again after the schedule is published.",
  NFL_SEASON_ALREADY_EXISTS: "This NFL season year is already in use.",
  OVERLAPPING_SEASON: "This pool already has an active or draft season.",
  SURVIVOR_SEASON_YEAR_OUT_OF_ORDER: "Choose an NFL year later than the last closed season.",
  SURVIVOR_DRAFT_ID_RETIRED: "That draft was abandoned. Submit again to create a new draft.",
  SURVIVOR_WEEK_ONE_STARTED: "Week 1 has already started. This NFL season can no longer be opened.",
  SURVIVOR_WEEK_NOT_AVAILABLE: "The reviewed schedule for this week is not available yet.",
  SURVIVOR_WEEK_NOT_OPEN: "This week is no longer open for picks.",
  SURVIVOR_SCHEDULE_CONFLICT: "The official schedule changed. Check the refreshed slate.",
  SURVIVOR_ON_HOLD: "The season is on hold. Check the standings for details.",
  SURVIVOR_NO_ENTRY: "You do not have an entry in this season.",
  SURVIVOR_ELIMINATED: "Your entry has been eliminated.",
  SURVIVOR_REVISION_STALE: "Your pick changed in another session. Check your saved pick before choosing again.",
  SURVIVOR_PICK_LOCKED: "The saved or selected game is locked. Check the latest slate.",
  SURVIVOR_GAME_UNAVAILABLE: "This game is no longer available. Check the latest slate.",
  SURVIVOR_TEAM_ALREADY_USED: "You have already used this team this season.",
  SURVIVOR_INVALID_SELECTION: "This team is not on the current slate for that game.",
  SURVIVOR_GAME_NOT_LOCKED: "This game is not eligible for a recorded result.",
  SURVIVOR_GAME_NOT_STARTED: "A final score requires a recorded kickoff. Verify the official game status first.",
  SURVIVOR_RESULT_STALE: "The result evidence changed. Review the latest result before trying again.",
  SURVIVOR_HOLD_STALE: "That hold is no longer open. Review the latest evidence.",
  SURVIVOR_RESTORATION_DOWNSTREAM_LOCKED: "A game in a later week is already locked. Keep the settled result and record your reason.",
  SURVIVOR_INVALID_RESOLUTION: "That action does not resolve this hold. Review the available actions.",
  SURVIVOR_REVIEW_PENDING: "Resolve the pending correction review before taking this action.",
  SURVIVOR_RESULTS_UNRESOLVED: "The prior week or a correction is still unresolved. Address that first.",
  SURVIVOR_NO_ELIGIBLE_GAMES: "No future eligible games are available on the reviewed slate yet.",
  SURVIVOR_GAMES_AVAILABLE: "Future games are available. Resume the week instead of waiving misses.",
  SURVIVOR_ROSTER_NOT_FROZEN: "Week 1 needs a verified kickoff before the roster can be frozen and misses can be waived.",
  SURVIVOR_SEASON_IMMUTABLE: "This archive is frozen because a later season is open.",
  IDEMPOTENCY_CONFLICT: "This command was already used for different terms. Review the latest state before trying again."
};
export const survivorErrorMessage = (error: unknown) => error instanceof ApiError ? survivorErrors[error.code] ?? errorMessage(error) : errorMessage(error);
const survivorRefreshCodes = new Set([
  "IDEMPOTENCY_CONFLICT", "SEASON_NOT_ACTIVE", "SEASON_NOT_DRAFT", "OVERLAPPING_SEASON", "SURVIVOR_REVISION_STALE", "SURVIVOR_PICK_LOCKED", "SURVIVOR_GAME_UNAVAILABLE",
  "SURVIVOR_TEAM_ALREADY_USED", "SURVIVOR_INVALID_SELECTION", "SURVIVOR_NO_ENTRY", "SURVIVOR_ELIMINATED", "SURVIVOR_WEEK_NOT_OPEN", "SURVIVOR_ON_HOLD",
  "NFL_SCHEDULE_UNVERIFIED", "SURVIVOR_SCHEDULE_CONFLICT", "SURVIVOR_RESULT_STALE", "SURVIVOR_HOLD_STALE", "SURVIVOR_REVIEW_PENDING", "SURVIVOR_SEASON_IMMUTABLE",
  "SURVIVOR_NO_ELIGIBLE_GAMES", "SURVIVOR_GAMES_AVAILABLE", "SURVIVOR_ROSTER_NOT_FROZEN", "SURVIVOR_RESULTS_UNRESOLVED", "SURVIVOR_GAME_NOT_LOCKED", "SURVIVOR_GAME_NOT_STARTED", "SURVIVOR_RESTORATION_DOWNSTREAM_LOCKED"
]);
export const survivorCommandRecovery = (error?: { code?: string; status?: number }) => {
  if (!error?.status || error.status >= 500 || error.status === 429) return "retry";
  if (error.status === 401 || error.status === 403 || (error.code && survivorRefreshCodes.has(error.code))) return "refresh";
  return "edit";
};

export type SurvivorPickRequest = z.infer<typeof saveSurvivorPickRequest>;
export type SurvivorResolutionRequest = z.infer<typeof survivorResolutionRequest>;
export type MemberPoolView = ReadPoolViewType | ReadSurvivorPoolView;
export const isSurvivorPoolView = (view: MemberPoolView): view is ReadSurvivorPoolView => "poolType" in view.pool && view.pool.poolType === "survivor";
export const survivorSeasonEndpoint = (slug: string, seasonId: string) => `/api/p/${encodeURIComponent(slug)}/survivor/seasons/${encodeURIComponent(seasonId)}`;
const checkedSurvivorSeason = <T extends { seasonId: string }>(seasonId: string, value: T): T => {
  if (value.seasonId !== seasonId) throw new ApiError("SURVIVOR_RESPONSE_MISMATCH", 502);
  return value;
};

type StraightQuoteRequest = z.infer<typeof straightWagerQuoteRequest>;
type TeaserQuoteRequest = z.infer<typeof teaserWagerQuoteRequest>;
type ParlayQuoteRequest = z.infer<typeof parlayWagerQuoteRequest>;
type OrderQuoteRequest = z.infer<typeof shareOrderQuoteRequest>;
const responseMismatch = () => { throw new ApiError("QUOTE_RESPONSE_MISMATCH", 502); };
export const parseStraightQuoteSuccess = (request: StraightQuoteRequest, value: unknown) => {
  const quote = straightWagerQuoteSnapshot.parse(value); const leg = quote.leg;
  if (quote.quoteKey !== request.quoteKey || quote.seasonId !== request.seasonId || quote.riskMicros !== request.riskMicros || quote.rulesetVersion !== request.rulesetVersion || leg.eventId !== request.leg.eventId || leg.canonicalBook !== request.leg.canonicalBook || leg.market !== request.leg.market || leg.selection !== request.leg.selection || leg.canonicalOfferProof.offerId !== request.leg.offerId || leg.offerVersion !== request.leg.offerVersion) responseMismatch();
  return quote;
};
export const parseTeaserQuoteSuccess = (request: TeaserQuoteRequest, value: unknown) => {
  const quote = teaserWagerQuoteSnapshot.parse(value);
  if (quote.quoteKey !== request.quoteKey || quote.seasonId !== request.seasonId || quote.riskMicros !== request.riskMicros || quote.teaserPoints !== request.teaserPoints || quote.rulesetVersion !== request.rulesetVersion || quote.legs.length !== request.legs.length) responseMismatch();
  quote.legs.forEach((leg, index) => { const expected = request.legs[index]; if (!expected || leg.eventId !== expected.eventId || leg.canonicalBook !== expected.canonicalBook || leg.market !== expected.market || leg.selection !== expected.selection || leg.canonicalOfferProof.offerId !== expected.offerId || leg.offerVersion !== expected.offerVersion) responseMismatch(); });
  return quote;
};
export const parseParlayQuoteSuccess = (request: ParlayQuoteRequest, value: unknown) => {
  const quote = parlayWagerQuoteSnapshot.parse(value);
  if (quote.quoteKey !== request.quoteKey || quote.seasonId !== request.seasonId || quote.riskMicros !== request.riskMicros || quote.rulesetVersion !== request.rulesetVersion || quote.legs.length !== request.legs.length) responseMismatch();
  quote.legs.forEach((leg, index) => { const expected = request.legs[index]; if (!expected || leg.eventId !== expected.eventId || leg.canonicalBook !== expected.canonicalBook || leg.market !== expected.market || leg.selection !== expected.selection || leg.canonicalOfferProof.offerId !== expected.offerId || leg.offerVersion !== expected.offerVersion) responseMismatch(); });
  return quote;
};
export const parseShareOrderQuoteSuccess = (request: OrderQuoteRequest, value: unknown, expectedMemberId = request.memberId) => {
  const quote = shareOrderQuoteSnapshot.parse(value);
  if (quote.seasonId !== request.seasonId || quote.memberId !== request.memberId || quote.memberId !== expectedMemberId || quote.mode !== request.mode || quote.amountMicros !== request.amountMicros) responseMismatch();
  return quote;
};
/** Placement builders deliberately select only authority fields, never response ownership/display fields. */
export const buildStraightPlacement = (quote: z.infer<typeof straightWagerQuoteSnapshot>, wagerId: string, mutationKey: string) => straightWagerPlacementRequest.parse({ wagerId, quoteKey: quote.quoteKey, quotedCommandVersion: quote.commandVersion, mutationKey, commandId: mutationKey, seasonId: quote.seasonId, riskMicros: quote.riskMicros, acceptedOdds: quote.acceptedOdds, rulesetVersion: quote.rulesetVersion, leg: quote.leg });
export const buildTeaserPlacement = (quote: z.infer<typeof teaserWagerQuoteSnapshot>, wagerId: string, mutationKey: string) => teaserWagerPlacementRequest.parse({ wagerId, quoteKey: quote.quoteKey, quotedCommandVersion: quote.commandVersion, mutationKey, commandId: mutationKey, seasonId: quote.seasonId, riskMicros: quote.riskMicros, acceptedOdds: quote.acceptedOdds, teaserPoints: quote.teaserPoints, rulesetVersion: quote.rulesetVersion, legs: quote.legs });
export const buildParlayPlacement = (quote: z.infer<typeof parlayWagerQuoteSnapshot>, wagerId: string, mutationKey: string) => parlayWagerPlacementRequest.parse({ wagerId, quoteKey: quote.quoteKey, quotedCommandVersion: quote.commandVersion, mutationKey, commandId: mutationKey, seasonId: quote.seasonId, riskMicros: quote.riskMicros, acceptedOdds: quote.acceptedOdds, rulesetVersion: quote.rulesetVersion, legs: quote.legs });
export const buildShareOrderExecution = (quote: z.infer<typeof shareOrderQuoteSnapshot>, mutationKey: string, reason: string) => executeShareOrderRequest.parse({ seasonId: quote.seasonId, memberId: quote.memberId, mode: quote.mode, amountMicros: quote.amountMicros, quote: { priceMicros: quote.priceMicros, commandVersion: quote.commandVersion }, reason, idempotencyKey: mutationKey });
export const parseAuditExportSuccess = (value: unknown): AuditExportResponse => auditExportResponse.parse(value);
export const parseOddsBoardSuccess = (value: unknown): OddsBoardResponseType => OddsBoardResponse.parse(value);
export const parseReadMyWagersSuccess = (value: unknown): ReadMyWagersType => ReadMyWagers.parse(value);
export const parseReadMessageBoardSuccess = (value: unknown) => ReadMessageBoardResponse.parse(value);
export const parseMessageBoardMutationSuccess = (value: unknown) => MessageBoardMutationResponse.parse(value);
export const parseMessageBoardPostSuccess = (value: unknown) => MessageBoardPostResponse.parse(value);

const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, { credentials: "same-origin", ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => ({})) as { code?: string } & T;
  if (!response.ok) throw new ApiError(body.code ?? "REQUEST_FAILED", response.status, body as Record<string, unknown>);
  return body;
};

export class TurnstileClientError extends Error {
  constructor() { super("TURNSTILE_UNAVAILABLE"); }
}

type TurnstileClient = {
  render: (container: HTMLElement, options: { sitekey: string; action: string; execution: "execute"; callback: (token: string) => void; "error-callback": () => void; "expired-callback": () => void }) => string;
  execute: (widgetId: string) => void;
  remove?: (widgetId: string) => void;
};
type TurnstileWindow = Window & { __officePoolRebornTurnstileReady?: Promise<TurnstileClient> };
const configuredSiteKey = () => {
  const siteKey = document.querySelector<HTMLMetaElement>('meta[name="turnstile-site-key"]')?.content;
  return siteKey && !siteKey.startsWith("%") ? siteKey : undefined;
};

/** Resolves only after the explicit Turnstile API script has fired its load event. */
const loadedTurnstileClient = async (): Promise<TurnstileClient> => {
  const loaded = (window as TurnstileWindow).__officePoolRebornTurnstileReady;
  if (!loaded) throw new TurnstileClientError();
  try {
    const client = await loaded;
    if (typeof client?.render !== "function" || typeof client.execute !== "function") throw new Error("TURNSTILE_CLIENT_INVALID");
    return client;
  } catch {
    throw new TurnstileClientError();
  }
};

/**
 * Explicit Turnstile widgets return their response exclusively through callbacks.
 * The target is visible to assistive technology and lives beside the protected form.
 */
export async function acquireTurnstileToken(target?: HTMLElement | null): Promise<string | undefined> {
  const siteKey = configuredSiteKey();
  if (!siteKey) return undefined;
  const turnstile = await loadedTurnstileClient();
  const container = target ?? document.createElement("div");
  const transientTarget = !target;
  if (!container.id) container.id = `turnstile-${crypto.randomUUID()}`;
  if (transientTarget) { container.setAttribute("aria-label", "Anti-abuse verification"); document.body.appendChild(container); }
  return new Promise<string>((resolve, reject) => {
    let widgetId = ""; let settled = false;
    const cleanup = () => {
      if (widgetId) turnstile.remove?.(widgetId);
      (container as HTMLElement & { replaceChildren?: () => void }).replaceChildren?.();
      if (transientTarget) container.remove();
    };
    const fail = () => { if (settled) return; settled = true; cleanup(); reject(new TurnstileClientError()); };
    const succeed = (token: string) => { if (!token) return fail(); if (settled) return; settled = true; cleanup(); resolve(token); };
    try {
      widgetId = turnstile.render(container, { sitekey: siteKey, action: "submit", execution: "execute", callback: succeed, "error-callback": fail, "expired-callback": fail });
      turnstile.execute(widgetId);
    } catch { fail(); }
  });
}

export type OpsSummary = {
  readiness: { operatorAllowlist: boolean; poolInspection: boolean; oddsJob: boolean; backupJob: boolean };
  jobs: Array<{ job_kind: string; status: string; freshness: "current" | "stale" | "unknown"; safe_category: string; observed_at: string | null; successful_at: string | null }>;
  limitations: { perPoolBackgroundMonitoring: false; automatedNotifications: false; inAppRepair: false };
};
export type PoolInspection = { initialized: boolean; status: "observed" | "unknown"; sampledAt: string; reconciliationRetryAt: string | null; discoveryRetryAt: string | null; outboxRetryAt: string | null; alarmAt: string | null; pendingReconciliationCount: number; pendingOutboxCount: number; exhaustedOutboxCount: number; exhaustedOutboxCategories: string[] };

export type Membership = { poolId: string; slug: string; poolName: string; poolType: PoolType; role: string; status: string; projectionVersion: string };
export type PoolGate = { membership: "member"; poolType: PoolType; offseason?: boolean } | { membership: "joinable"; poolName: string; signupsOpen: true } | { membership: "closed"; signupsOpen: false };
type Turnstile = { turnstileToken?: string };

export type Session = { user?: { id: string; name: string; email: string } };
const sessionInvalidated = "share-pool:session-invalidated";
export const invalidateSession = () => window.dispatchEvent(new Event(sessionInvalidated));
export const onSessionInvalidated = (listener: () => void) => {
  window.addEventListener(sessionInvalidated, listener);
  return () => window.removeEventListener(sessionInvalidated, listener);
};
const poolViewInvalidated = "share-pool:pool-view-invalidated";
const poolBoardRead = "share-pool:pool-board-read";
/** Generic pool-view refreshes preserve cached member-specific board-read state until the server responds. */
export const invalidatePoolView = () => window.dispatchEvent(new Event(poolViewInvalidated));
/** Only successful board reads and mutations may optimistically clear the unread marker. */
export const invalidatePoolViewForBoardRead = () => window.dispatchEvent(new Event(poolBoardRead));
export const onPoolViewInvalidated = (listener: () => void) => {
  window.addEventListener(poolViewInvalidated, listener);
  return () => window.removeEventListener(poolViewInvalidated, listener);
};
export const onPoolBoardRead = (listener: () => void) => {
  window.addEventListener(poolBoardRead, listener);
  return () => window.removeEventListener(poolBoardRead, listener);
};

const REQUEST_TIMEOUT_MS = 5_000;
/** A withheld completed quote or placement must return control to its retry state. */
const boundedJson = <T>(path: string, init?: RequestInit) => json<T>(path, { ...init, signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

const scoreRows = z.array(z.object({ eventId: z.string(), home: z.string().regex(/^\d+$/), away: z.string().regex(/^\d+$/) }));
export const api = {
  scores: async (slug: string) => new Map(scoreRows.parse(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/scores`)).map(row => [row.eventId, { home: Number(row.home), away: Number(row.away) }])),
  session: async (): Promise<Session> => (await json<Session | null>("/api/auth/get-session", { method: "GET", headers: {} })) ?? {},
  poolCreationOptions: async () => PoolCreationOptions.parse(await boundedJson<unknown>("/api/pools/creation-options")),
  memberships: () => json<{ memberships: Membership[] }>("/api/pools", { method: "GET", headers: {} }),
  opsSummary: () => json<OpsSummary>("/ops/api/summary", { method: "GET", headers: {} }),
  inspectPool: (poolId: string) => json<PoolInspection>(`/ops/api/pools/${encodeURIComponent(poolId)}/inspection`, { method: "GET", headers: {} }),
  gate: (slug: string) => json<PoolGate>(`/api/p/${encodeURIComponent(slug)}/gate`, { method: "GET", headers: {} }),
  signUp: (name: string, email: string, password: string, security: Turnstile) => json("/api/auth/sign-up/email", { method: "POST", body: JSON.stringify({ name, email, password, ...security }) }),
  signIn: (email: string, password: string, security: Turnstile) => json("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email, password, ...security }) }),
  signOut: () => json("/api/auth/sign-out", { method: "POST", body: JSON.stringify({}) }),
  forgotPassword: (email: string, next: string) => json("/api/auth/request-password-reset", { method: "POST", body: JSON.stringify({ email, redirectTo: `${location.origin}/reset-password?next=${encodeURIComponent(next)}` }) }),
  resetPassword: (token: string, newPassword: string) => json("/api/auth/reset-password", { method: "POST", body: JSON.stringify({ token, newPassword }) }),
  createPool: async (input: { poolName: string; slug: string; password: string; idempotencyKey: string; poolType?: PoolType } & Turnstile) => {
    const result = await json<{ slug: string; poolType: PoolType; status: string }>("/api/pools", { method: "POST", body: JSON.stringify(input) });
    if (result.status === "initializing") throw new ApiError("POOL_INITIALIZING", 503);
    if (result.status !== "ready") throw new ApiError("POOL_UNAVAILABLE", 503);
    return result;
  },
  joinPool: (slug: string, password: string, idempotencyKey: string, security: Turnstile) => json(`/api/p/${encodeURIComponent(slug)}/join`, { method: "POST", body: JSON.stringify({ password, idempotencyKey, ...security }) }),
  updateNickname: (slug: string, displayName: string, idempotencyKey: string) => api.command(slug, "/nickname", { displayName, idempotencyKey }),
  poolView: async (slug: string): Promise<ReadPoolViewType> => ReadPoolView.parse(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/view`, { method: "GET", headers: {} })),
  survivorPoolView: async (slug: string): Promise<ReadSurvivorPoolView> => ReadSurvivorPoolView.parse(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/survivor/view`)),
  memberPoolView: async (slug: string): Promise<MemberPoolView> => {
    try { return await api.poolView(slug); }
    catch (error) {
      // PoolDO checks active membership before returning WRONG_POOL_FORMAT.
      if (!(error instanceof ApiError) || error.code !== "WRONG_POOL_FORMAT") throw error;
      return api.survivorPoolView(slug);
    }
  },
  survivorSeason: async (slug: string, seasonId: string) => checkedSurvivorSeason(seasonId, ReadSurvivorSeason.parse(await boundedJson<unknown>(survivorSeasonEndpoint(slug, seasonId)))),
  survivorWeek: async (slug: string, seasonId: string, week: number) => {
    const data = checkedSurvivorSeason(seasonId, ReadSurvivorWeek.parse(await boundedJson<unknown>(`${survivorSeasonEndpoint(slug, seasonId)}/weeks/${week}`)));
    if (data.slate.week !== week) throw new ApiError("SURVIVOR_RESPONSE_MISMATCH", 502);
    return data;
  },
  saveSurvivorPick: async (slug: string, seasonId: string, week: number, body: SurvivorPickRequest) => {
    const saved = checkedSurvivorSeason(seasonId, SurvivorPickSaved.parse(await boundedJson<unknown>(`${survivorSeasonEndpoint(slug, seasonId)}/weeks/${week}/pick`, { method: "POST", body: JSON.stringify(body) })));
    if (saved.week !== week || saved.gameId !== body.gameId || saved.teamId !== body.teamId || saved.revision !== body.expectedRevision + 1) throw new ApiError("SURVIVOR_RESPONSE_MISMATCH", 502);
    return saved;
  },
  resolveSurvivor: async (slug: string, seasonId: string, body: SurvivorResolutionRequest) => checkedSurvivorSeason(seasonId,
    SurvivorResolutionApplied.parse(await boundedJson<unknown>(`${survivorSeasonEndpoint(slug, seasonId)}/resolutions`, { method: "POST", body: JSON.stringify(body) }))),
  readMessageBoard: async (slug: string) => parseReadMessageBoardSuccess(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/board/read`, { method: "POST", body: JSON.stringify({}) })),
  createMessageBoardPost: async (slug: string, body: { text: string; idempotencyKey: string; announcement: boolean }) => parseMessageBoardPostSuccess(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/board/posts`, { method: "POST", body: JSON.stringify(body) })),
  replyToMessageBoardPost: async (slug: string, postId: string, body: { text: string; idempotencyKey: string }) => parseMessageBoardMutationSuccess(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/board/posts/${encodeURIComponent(postId)}/replies`, { method: "POST", body: JSON.stringify(body) })),
  // Bound a lost local/network odds response so stale-confirmation replay remains reachable.
  odds: async (slug: string, query = ""): Promise<OddsBoardResponseType> => parseOddsBoardSuccess(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/odds${query}`, { method: "GET", headers: {}, signal: AbortSignal.timeout(5_000) })),
  matchup: async (slug: string, eventId: string): Promise<EspnMatchupResponseType> => EspnMatchupResponse.parse(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/matchups/${encodeURIComponent(eventId)}`, { method: "GET", headers: {} })),
  matchupBox: async (slug: string, eventId: string): Promise<EspnBoxScoreResponseType> => EspnBoxScoreResponse.parse(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/matchups/${encodeURIComponent(eventId)}/box`, { method: "GET", headers: {} })),
  matchupExposure: async (slug: string, eventId: string): Promise<PoolExposureResponseType> => PoolExposureResponse.parse(await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/matchups/${encodeURIComponent(eventId)}/exposure`, { method: "GET", headers: {} })),
  standings: async (slug: string): Promise<ReadStandingsType> => ReadStandings.parse(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/standings`, { method: "GET", headers: {} })),
  activity: async (slug: string): Promise<ReadActivityType> => ReadActivity.parse(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/activity`, { method: "GET", headers: {} })),
  history: async (slug: string, seasonId: string): Promise<ReadSeasonHistoryType> => ReadSeasonHistory.parse(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/history/${encodeURIComponent(seasonId)}`, { method: "GET", headers: {} })),
  auditExport: async (slug: string): Promise<AuditExportResponse> => parseAuditExportSuccess(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/export`, { method: "GET", headers: {} })),
  wagers: async (slug: string): Promise<ReadMyWagersType> => parseReadMyWagersSuccess(await json<unknown>(`/api/p/${encodeURIComponent(slug)}/wagers`, { method: "GET", headers: {} })),
  /** Administration retries need a bounded lost-response path so the frozen command can be replayed. */
  command: (slug: string, path: string, body: unknown) => boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}${path}`, { method: "POST", body: JSON.stringify(body) }),
  /** Non-wager durable placement/execution retries only need bounded response recovery. */
  placeCommand: (slug: string, path: string, body: unknown) => boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}${path}`, { method: "POST", body: JSON.stringify(body) }),
  /** A wager route probes the exact frozen command before mutable work, making its status replays safe. */
  placeWager: (slug: string, path: string, body: unknown) => retryWagerPlacement(() => boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}${path}`, { method: "POST", body: JSON.stringify(body) })),
  quoteStraight: async (slug: string, body: StraightQuoteRequest) => parseStraightQuoteSuccess(body, await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/wagers/straight/quote`, { method: "POST", body: JSON.stringify(body) })),
  quoteTeaser: async (slug: string, body: TeaserQuoteRequest) => parseTeaserQuoteSuccess(body, await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/wagers/teasers/quote`, { method: "POST", body: JSON.stringify(body) })),
  quoteParlay: async (slug: string, body: ParlayQuoteRequest) => parseParlayQuoteSuccess(body, await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/wagers/parlays/quote`, { method: "POST", body: JSON.stringify(body) })),
  quoteOrder: async (slug: string, body: OrderQuoteRequest, expectedMemberId = body.memberId) => parseShareOrderQuoteSuccess(body, await boundedJson<unknown>(`/api/p/${encodeURIComponent(slug)}/admin/orders/quote`, { method: "POST", body: JSON.stringify(body) }), expectedMemberId),
  reverseOrder: (slug: string, orderId: string, body: { reason: string; idempotencyKey: string }) => json<unknown>(`/api/p/${encodeURIComponent(slug)}/admin/orders/${encodeURIComponent(orderId)}/reverse`, { method: "POST", body: JSON.stringify(body) }),
  confirmSuperBowl: (slug: string, seasonId: string, eventId: string, idempotencyKey: string) => api.command(slug, `/admin/seasons/${encodeURIComponent(seasonId)}/super-bowl/confirm`, { eventId, idempotencyKey })
};
