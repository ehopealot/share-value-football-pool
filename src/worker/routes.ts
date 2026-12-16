import { ReadSurvivorSeason, ReadSurvivorWeek, saveSurvivorPickRequest, survivorResolutionRequest, SurvivorAuditExport, SurvivorPickSaved, SurvivorResolutionApplied } from "../contracts/survivor";
import { nflWeekNumber } from "../odds/nfl-schedule";
import { systemClock, type Clock } from "../platform/clock";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { normalizeSlug, PoolRegistry } from "../services/pool-registry";
import { DurablePoolCommandClient } from "../services/pool-command-client";
import { freeSeasonEntitlement, type SeasonEntitlementService } from "../services/season-entitlement";
import { PoolCommandError, PoolCommandRouter } from "./do-router";
import { abandonSurvivorDraftRequest, auditExportResponse, createPoolRequest, createSeasonRequest, decimalString, executeShareOrderRequest, joinPoolRequest, memberStatusRequest, messageBoardMutationRequest, messageBoardPostRequest, messageBoardReadRequest, MessageBoardMutationResponse, MessageBoardPostResponse, OddsBoardResponse, EspnMatchupResponse, EspnBoxScoreResponse, PoolExposureResponse, parlayWagerPlacementRequest, parlayWagerQuoteRequest, parlayWagerQuoteSnapshot, ReadActivity, ReadMessageBoardResponse, ReadMyWagers, ReadPoolView, ReadSurvivorPoolView, ReadSeasonHistory, ReadStandings, regradeWagerRequest, reverseShareOrderRequest, seasonAnnotationRequest, seasonCommandRequest, shareOrderQuoteRequest, straightWagerPlacementRequest, straightWagerQuoteRequest, straightWagerQuoteSnapshot, teaserWagerPlacementRequest, teaserWagerQuoteRequest, teaserWagerQuoteSnapshot, transferCommissionerRequest, updateMemberNicknameRequest, updatePoolSettingsRequest, voidWagerRequest } from "../contracts/http";
import { LineChangedError, QuoteLineChangedError, canonicalizeWagerQuote, decodeStoredOffer, quoteRequestMatchesCanonical, revalidateLiveWagerOffers } from "./offer-quotes";
import { RateLimiter } from "../security/rate-limit";
import { verifyTurnstile } from "../security/turnstile";
import { offerIsStale } from "../odds/ingestion";
import type { League, ProviderEvent } from "../odds/types";
import { MICROS_PER_UNIT } from "../domain/fixed-point";
import type { PoolJoinNotifier, PoolNotifier } from "../auth/email-sender";
import { lookupEspnMatchup, lookupEspnBoxScore, type EspnMatchupCache } from "../services/espn-matchup";
import { inWeek, weekStartOf } from "../domain/betting-week";
import type { PoolType } from "../contracts/commands";
import { scheduleOperationalAlert, type OperationalAlert, type OperationalAlerts } from "../services/operational-alerts";

export type AuthenticatedUser = { id: string; name: string };
export type RouteDependencies = {
  db: D1Database; pools: DurableObjectNamespace; commandAuthenticatorKey?: string; turnstileSecret?: string;
  /** Fixed in production; local callers derive the request hostname. */
  turnstileExpectedHostname?: string;
  /** Deliberate local-development opt-in; production must never enable it, and false or omission fails closed. */
  allowInsecureLocalAuth?: boolean;
  /** New Survivor pools are enabled only in isolated local replay. */
  survivorCreationEnabled?: boolean;
  currentUser(request: Request): Promise<AuthenticatedUser | null>;
  recentlyAuthenticated?(request: Request, user: AuthenticatedUser): Promise<boolean>;
  entitlement?: SeasonEntitlementService; limiter?: RateLimiter; fetcher?: typeof fetch; poolNotifier?: PoolNotifier;
  /** @deprecated Use poolNotifier. */
  poolJoinNotifier?: PoolJoinNotifier;
  /** Local composition can renew its deterministic board before an authenticated odds read. */
  beforeOddsRead?: () => Promise<void>;
  contestClock?: Clock;
  /** Best-effort live refresh; failures leave the existing placement checks authoritative. */
  refreshPlacementOdds?: (leagues: League[]) => Promise<ProviderEvent[] | void>;
  placementRefreshLimiter?: RateLimiter;
  /** Matchup data stays outside D1: ESPN reads use this ephemeral Cache API blob store. */
  matchupCache?: EspnMatchupCache;
  matchupFetcher?: typeof fetch;
  matchupDetailsLimiter?: RateLimiter;
  /** Deploy-scoped salt so each deploy starts with a cold matchup cache while iterating. */
  matchupCacheScope?: string;
  operationalAlerts?: OperationalAlerts;
};
const jsonError = (c: Context, code: string, status: 400 | 401 | 403 | 404 | 429 | 503 = 400) => c.json({ code }, status);
const clientIp = (c: Context) => c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
const csrf = (c: Context) => {
  const origin = c.req.header("origin");
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return origin === parsed.origin && parsed.origin === new URL(c.req.url).origin;
  } catch { return false; }
};
const quoteRequestFingerprint = (ticket: Record<string, unknown>) => JSON.stringify(ticket);
// Expected business/authorization rejections are not incidents. Unknown technical errors are.
const expectedWagerRejections = new Set(["BETTING_CLOSED", "FORBIDDEN", "SUSPENDED", "IDEMPOTENCY_CONFLICT", "INVALID_COMMAND", "WRONG_POOL_FORMAT", "INVALID_PLACEMENT_REPLAY_PROBE", "INVALID_QUOTE", "QUOTE_NOT_FOUND", "LINE_CHANGED", "ORDER_QUOTE_STALE", "MARKET_LOCKED", "MARKET_STALE", "MARKET_UNAVAILABLE", "NON_CANONICAL_QUOTE", "INSUFFICIENT_SHARES", "SIDE_BET_LIMIT", "WHOLE_SHARE_RISK_REQUIRED", "SEASON_CLOSED", "SEASON_NOT_ACTIVE", "SEASON_NOT_FOUND", "SHARE_ACCOUNT_NOT_FOUND", "POOL_NOT_AVAILABLE", "POOL_NOT_INITIALIZED", "INVALID_OFFER_SNAPSHOT", "INVALID_PARLAY_TERMS", "INVALID_TEASER_TERMS", "INVALID_WAGER_LEG"]);
const recipientChunkSize = 100;
const announcementSendIntervalMs = 250;
const pause = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
type NotificationKind = "commissioner_announcement" | "message_board_reply" | "pool_join" | "share_order_fulfilled" | "commissioner_transfer";
const logNotificationFailure = (notification: NotificationKind) => {
  console.error({ event: "notification_delivery_failed", notification });
};
const internalMessageBoardReplyResponse = z.object({ commandVersion: decimalString, replyId: z.string().min(1), postAuthorId: z.string().min(1), replayed: z.boolean() }).strict();
const legacyMessageBoardReplyReplayResponse = z.object({ commandVersion: decimalString, replayed: z.literal(true) }).strict();

/** Installs authenticated pool reads and mutations, including wagers, exports, and message-board routes. */
export function installPoolRoutes(app: Hono, dependencies: RouteDependencies): void {
  const registry = new PoolRegistry(dependencies.db, new DurablePoolCommandClient(dependencies.pools), dependencies.commandAuthenticatorKey, dependencies.survivorCreationEnabled);
  const contestClock = dependencies.contestClock ?? systemClock;
  const router = new PoolCommandRouter(registry, dependencies.pools, dependencies.db, contestClock);
  const limiter = dependencies.limiter ?? new RateLimiter();
  const placementRefreshLimiter = dependencies.placementRefreshLimiter ?? new RateLimiter(10, 60_000);
  const matchupDetailsLimiter = dependencies.matchupDetailsLimiter ?? new RateLimiter(30, 60_000);
  const poolNotifier = dependencies.poolNotifier ?? dependencies.poolJoinNotifier;
  const report = (c: Context, alert: OperationalAlert) => {
    if (!dependencies.operationalAlerts) return;
    try { scheduleOperationalAlert(c.executionCtx, dependencies.operationalAlerts, alert); } catch { /* context unavailable: best effort */ }
  };
  const requireUser = async (c: Context) => {
    if (!csrf(c)) return undefined;
    return dependencies.currentUser(c.req.raw);
  };
  const mutation = async (c: Context, action: (user: AuthenticatedUser) => Promise<Response>) => {
    const user = await requireUser(c);
    if (user === undefined) return jsonError(c, "CSRF_REJECTED", 403);
    if (!user) return jsonError(c, "UNAUTHENTICATED", 401);
    try { return await action(user); } catch (error) {
      const wagerAlertScope: unknown = c.get("wagerAlertScope");
      if (typeof wagerAlertScope === "string" && /\/wagers\/(straight|teasers|parlays)\/(quote|place)$/.test(c.req.path) && !(error instanceof QuoteLineChangedError) && !(error instanceof LineChangedError) && !expectedWagerRejections.has(error instanceof Error ? error.message : "")) {
        report(c, { kind: "placement", scope: wagerAlertScope });
      }
      // A malformed post-commit authority response leaves the browser with an unknown outcome.
      if (error instanceof z.ZodError) return jsonError(c, "POOL_UNAVAILABLE", 503);
      const code = error instanceof Error ? error.message : "COMMAND_FAILED";
      const unavailable = code === "POOL_UNAVAILABLE" || code === "POOL_NOT_AVAILABLE";
      if (error instanceof QuoteLineChangedError) return c.json({ code: "LINE_CHANGED", reconfirmationRequired: true }, 400);
      if (error instanceof LineChangedError) return c.json({ code: "LINE_CHANGED", replacement: error.replacement, reconfirmationRequired: true }, 400);
      if (error instanceof PoolCommandError) return c.json({ ...error.details, code, ...(code === "ORDER_QUOTE_STALE" ? { reconfirmationRequired: true } : {}) }, unavailable ? 503 : code === "FORBIDDEN" || code === "SUSPENDED" ? 403 : 400);
      if (code === "FORBIDDEN" || code === "SUSPENDED" || code === "POOL_FORMAT_DISABLED") return jsonError(c, code, 403);
      return jsonError(c, code, unavailable ? 503 : 400);
    }
  };

  // Common notifications use only authority-checked directory fields, not D1 membership projections.
  const notificationDirectory = async (slug: string, actorId: string) => {
    const identity = { commandId: crypto.randomUUID(), actorId };
    try { return ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", ...identity })); }
    catch (error) {
      if (!(error instanceof PoolCommandError) || error.message !== "WRONG_POOL_FORMAT") throw error;
      return ReadSurvivorPoolView.parse(await router.send(slug, { type: "ReadSurvivorPoolView", ...identity }));
    }
  };

  /** Best-effort only: a committed announcement never waits for, retries, or exposes mail delivery. */
  const dispatchCommissionerAnnouncement = async (input: { slug: string; actor: AuthenticatedUser; postId: string; text: string; boardUrl: string }) => {
    if (!poolNotifier) return;
    const view = await notificationDirectory(input.slug, input.actor.id);
    const recipientIds = view.members.filter((member) => member.status === "active" && member.memberId !== view.pool.commissionerId && member.memberId !== input.actor.id).map((member) => member.memberId);
    const authorName = view.members.find((member) => member.memberId === input.actor.id)?.displayName ?? input.actor.name;
    let firstRecipient = true;
    for (let offset = 0; offset < recipientIds.length; offset += recipientChunkSize) {
      const ids = recipientIds.slice(offset, offset + recipientChunkSize);
      if (!ids.length) continue;
      const recipients = await dependencies.db.prepare(`SELECT id, email FROM user WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: string; email: string }>();
      for (const recipient of recipients.results) {
        if (!firstRecipient) await pause(announcementSendIntervalMs);
        firstRecipient = false;
        await poolNotifier.notifyCommissionerAnnouncement({ to: recipient.email, poolName: view.pool.name, authorName, text: input.text, boardUrl: input.boardUrl, idempotencyKey: `announcement/${input.postId}/${recipient.id}` }).catch(() => logNotificationFailure("commissioner_announcement"));
      }
    }
  };

  /** Best-effort only: a reply remains committed even when delivery fails or its original author is no longer active. */
  const dispatchMessageBoardReply = async (input: { slug: string; actor: AuthenticatedUser; replyId: string; postAuthorId: string; text: string; boardUrl: string }) => {
    const notify = poolNotifier?.notifyMessageBoardReply;
    if (!notify) return;
    const view = await notificationDirectory(input.slug, input.actor.id);
    const originalAuthor = view.members.find((member) => member.memberId === input.postAuthorId);
    if (!originalAuthor || originalAuthor.status !== "active") return;
    const recipient = await dependencies.db.prepare("SELECT email FROM user WHERE id = ?").bind(input.postAuthorId).first<{ email: string }>();
    if (!recipient?.email) return;
    const replierName = view.members.find((member) => member.memberId === input.actor.id)?.displayName ?? input.actor.name;
    await notify({ to: recipient.email, poolName: view.pool.name, replierName, text: input.text, boardUrl: input.boardUrl, idempotencyKey: `reply/${input.replyId}/${input.postAuthorId}` });
  };

  const memberRead = async (c: Context, action: (user: AuthenticatedUser) => Promise<Response>) => {
    const user = await dependencies.currentUser(c.req.raw);
    if (!user) return jsonError(c, "UNAUTHENTICATED", 401);
    try { return await action(user); } catch (error) {
      const code = error instanceof Error ? error.message : "COMMAND_FAILED";
      if (code === "FORBIDDEN" || code === "SUSPENDED") return jsonError(c, code, 403);
      return jsonError(c, code, code === "POOL_UNAVAILABLE" || code === "POOL_NOT_AVAILABLE" ? 503 : 400);
    }
  };

  /** Projected directory data is discovery-only; direct pool access always rechecks the PoolDO. */
  app.get("/api/pools", async (c) => {
    const user = await dependencies.currentUser(c.req.raw);
    if (!user) return jsonError(c, "UNAUTHENTICATED", 401);
    const result = await dependencies.db.prepare("SELECT m.pool_id AS poolId, r.normalized_slug AS slug, m.pool_name AS poolName, m.role, m.status, m.projection_version AS projectionVersion, m.pool_type AS poolType FROM membership_projection m JOIN pool_registry r ON r.pool_id = m.pool_id WHERE m.user_id = ? AND m.status = 'active' ORDER BY m.pool_name COLLATE NOCASE").bind(user.id).all<{ poolId: string; slug: string; poolName: string; role: string; status: string; projectionVersion: string; poolType: PoolType }>();
    return c.json({ memberships: result.results });
  });
  app.get("/api/pools/creation-options", (c) => {
    c.header("Cache-Control", "private, no-store");
    return memberRead(c, async () => c.json({ poolTypes: dependencies.survivorCreationEnabled === true ? ["share", "survivor"] : ["share"] }));
  });
  app.get("/api/p/:slug/gate", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const user = await dependencies.currentUser(c.req.raw);
    if (!user) return jsonError(c, "UNAUTHENTICATED", 401);
    try { return c.json(await router.send(c.req.param("slug"), { type: "ReadPoolGate", commandId: crypto.randomUUID(), actorId: user.id })); }
    catch (error) {
      const code = error instanceof Error ? error.message : "COMMAND_FAILED";
      if (code === "SUSPENDED") return jsonError(c, code, 403);
      return jsonError(c, code, code === "POOL_UNAVAILABLE" || code === "POOL_NOT_AVAILABLE" ? 503 : 400);
    }
  });

  const read = (type: "ReadPoolView" | "ReadStandings" | "ReadActivity" | "ReadMyWagers" | "ReadSeasonHistory") => (c: Context) => memberRead(c, async (user) => {
    const slug = c.req.param("slug");
    if (!slug) return jsonError(c, "INVALID_REQUEST");
    if (type === "ReadSeasonHistory") {
      const seasonId = c.req.param("seasonId");
      if (!seasonId) return jsonError(c, "INVALID_REQUEST");
      return c.json(ReadSeasonHistory.parse(await router.send(slug, { type, commandId: crypto.randomUUID(), actorId: user.id, seasonId })));
    }
    const result = await router.send(slug, { type, commandId: crypto.randomUUID(), actorId: user.id });
    if (type === "ReadPoolView") {
      const view = ReadPoolView.parse(result);
      // Email addresses are fetched only after the PoolDO proves this reader is the commissioner.
      if (view.currentMember.role !== "commissioner") return c.json(ReadPoolView.parse({ ...view, members: view.members.map(({ email: _email, ...member }) => member) }));
      const emailByMemberId = new Map<string, string>();
      const memberIds = view.members.map((member) => member.memberId);
      for (let offset = 0; offset < memberIds.length; offset += recipientChunkSize) {
        const ids = memberIds.slice(offset, offset + recipientChunkSize);
        const users = await dependencies.db.prepare(`SELECT id, email FROM user WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: string; email: string }>();
        for (const member of users.results) emailByMemberId.set(member.id, member.email);
      }
      return c.json(ReadPoolView.parse({ ...view, members: view.members.map((member) => {
        const email = emailByMemberId.get(member.memberId);
        return email ? { ...member, email } : member;
      }) }));
    }
    const schema = type === "ReadStandings" ? ReadStandings : type === "ReadActivity" ? ReadActivity : ReadMyWagers;
    return c.json(schema.parse(result));
  });
  app.get("/api/p/:slug/view", read("ReadPoolView"));
  app.use("/api/p/:slug/survivor/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.get("/api/p/:slug/survivor/view", (c) => memberRead(c, async (user) => c.json(ReadSurvivorPoolView.parse(await router.send(c.req.param("slug"), { type: "ReadSurvivorPoolView", commandId: crypto.randomUUID(), actorId: user.id })))));
  const survivorSeasonPath = "/api/p/:slug/survivor/seasons/:seasonId";
  const getWeek = (value: string) => /^(?:[1-9]|1[0-8])$/.test(value) ? nflWeekNumber.safeParse(Number(value)) : nflWeekNumber.safeParse(undefined);
  app.get(survivorSeasonPath, (c) => memberRead(c, async (user) => c.json(ReadSurvivorSeason.parse(await router.send(c.req.param("slug"), {
    type: "ReadSurvivorSeason", commandId: crypto.randomUUID(), actorId: user.id, seasonId: c.req.param("seasonId")
  })))));
  app.get(`${survivorSeasonPath}/weeks/:week`, (c) => memberRead(c, async (user) => {
    const week = getWeek(c.req.param("week"));
    if (!week.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(ReadSurvivorWeek.parse(await router.send(c.req.param("slug"), { type: "ReadSurvivorWeek", commandId: crypto.randomUUID(), actorId: user.id, seasonId: c.req.param("seasonId"), week: week.data })));
  }));
  app.get(`${survivorSeasonPath}/export`, (c) => memberRead(c, async (user) => c.json(SurvivorAuditExport.parse(await router.send(c.req.param("slug"), {
    type: "ReadSurvivorExport", commandId: crypto.randomUUID(), actorId: user.id, seasonId: c.req.param("seasonId")
  })))));
  app.post(`${survivorSeasonPath}/weeks/:week/pick`, (c) => mutation(c, async (user) => {
    const week = getWeek(c.req.param("week"));
    const input = saveSurvivorPickRequest.safeParse(await c.req.json().catch(() => null));
    if (!week.success || !input.success) return jsonError(c, "INVALID_REQUEST");
    const { idempotencyKey, ...terms } = input.data;
    return c.json(SurvivorPickSaved.parse(await router.send(c.req.param("slug"), { type: "SaveSurvivorPick", commandId: idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId"), week: week.data, ...terms })));
  }));
  app.post(`${survivorSeasonPath}/resolutions`, (c) => mutation(c, async (user) => {
    const input = survivorResolutionRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(SurvivorResolutionApplied.parse(await router.send(c.req.param("slug"), { type: "ResolveSurvivorHold", commandId: input.data.idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId"), resolution: input.data.resolution })));
  }));
  app.get("/api/p/:slug/standings", read("ReadStandings"));
  app.get("/api/p/:slug/activity", read("ReadActivity"));
  app.get("/api/p/:slug/scores", (c) => memberRead(c, async (user) => {
    const slug = c.req.param("slug");
    if (!slug) return jsonError(c, "INVALID_REQUEST");
    ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    const now = contestClock.now();
    // Final scores bridge the interval between provider finalization and ticket settlement.
    const { results } = await dependencies.db.prepare("SELECT id AS eventId, home_score AS home, away_score AS away FROM sports_event WHERE omitted_at IS NULL AND status IN ('in_progress', 'final') AND starts_at BETWEEN ? AND ? AND home_score IS NOT NULL AND away_score IS NOT NULL")
      .bind(new Date(now.getTime() - 7 * 86400_000).toISOString(), now.toISOString()).all();
    return c.json(results);
  }));
  app.get("/api/p/:slug/wagers", read("ReadMyWagers"));
  app.get("/api/p/:slug/history/:seasonId", read("ReadSeasonHistory"));
  app.get("/api/p/:slug/export", (c) => memberRead(c, async (user) => c.json(auditExportResponse.parse(await router.send(c.req.param("slug"), { type: "ReadAuditExport", commandId: crypto.randomUUID(), actorId: user.id })))));
  // Reading the board advances a durable per-member watermark, so it shares the CSRF-protected mutation boundary.
  app.post("/api/p/:slug/board/read", (c) => mutation(c, async (user) => {
    const parsed = messageBoardReadRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    const slug = c.req.param("slug");
    if (!slug) return jsonError(c, "INVALID_REQUEST");
    return c.json(ReadMessageBoardResponse.parse(await router.send(slug, { type: "ReadMessageBoard", commandId: crypto.randomUUID(), actorId: user.id })));
  }));
  app.post("/api/p/:slug/board/posts", (c) => mutation(c, async (user) => {
    const parsed = messageBoardPostRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    const slug = c.req.param("slug");
    if (!slug) return jsonError(c, "INVALID_REQUEST");
    const result = MessageBoardPostResponse.parse(await router.send(slug, { type: "CreateMessageBoardPost", commandId: parsed.data.idempotencyKey, actorId: user.id, text: parsed.data.text, announcement: parsed.data.announcement }));
    if (result.isAnnouncement && !result.replayed && result.postId && poolNotifier) {
      const boardUrl = new URL(`/p/${encodeURIComponent(slug)}/board#post-${encodeURIComponent(result.postId)}`, c.req.url).toString();
      c.executionCtx.waitUntil(dispatchCommissionerAnnouncement({ slug, actor: user, postId: result.postId, text: parsed.data.text, boardUrl }).catch(() => logNotificationFailure("commissioner_announcement")));
    }
    return c.json(result);
  }));
  app.post("/api/p/:slug/board/posts/:postId/replies", (c) => mutation(c, async (user) => {
    const parsed = messageBoardMutationRequest.safeParse(await c.req.json());
    const slug = c.req.param("slug"); const postId = c.req.param("postId");
    if (!parsed.success || !slug || !postId) return jsonError(c, "INVALID_REQUEST");
    const raw = await router.send(slug, { type: "ReplyToMessageBoardPost", commandId: parsed.data.idempotencyKey, actorId: user.id, postId, text: parsed.data.text });
    const reply = internalMessageBoardReplyResponse.safeParse(raw);
    if (reply.success) {
      const result = MessageBoardMutationResponse.parse({ commandVersion: reply.data.commandVersion });
      if (!reply.data.replayed && reply.data.postAuthorId !== user.id && poolNotifier?.notifyMessageBoardReply) {
        const boardUrl = new URL(`/p/${encodeURIComponent(slug)}/board#post-${encodeURIComponent(postId)}`, c.req.url).toString();
        c.executionCtx.waitUntil(dispatchMessageBoardReply({ slug, actor: user, replyId: reply.data.replyId, postAuthorId: reply.data.postAuthorId, text: parsed.data.text, boardUrl }).catch(() => logNotificationFailure("message_board_reply")));
      }
      return c.json(result);
    }
    const legacyReplay = legacyMessageBoardReplyReplayResponse.safeParse(raw);
    if (!legacyReplay.success) throw new z.ZodError([]);
    return c.json(MessageBoardMutationResponse.parse({ commandVersion: legacyReplay.data.commandVersion }));
  }));

  /** Canonical odds-event IDs prevent callers from choosing arbitrary ESPN teams; details are current-week only. */
  app.get("/api/p/:slug/matchups/:eventId", (c) => memberRead(c, async (user) => {
    const slug = c.req.param("slug"); const eventId = c.req.param("eventId");
    if (!slug || !eventId) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    /** Started and finished events also serve pregame detail fields, so status is not a filter; ESPN state decides the page's view. */
    const event = await dependencies.db.prepare("SELECT id, league, home_team, away_team, starts_at FROM sports_event WHERE id = ?").bind(eventId).first<{ id: string; league: string; home_team: string; away_team: string; starts_at: string }>();
    const activeWeek = weekStartOf(contestClock.now()).toISOString();
    if (!event || (event.league !== "nfl" && event.league !== "ncaaf") || !inWeek(event.starts_at, activeWeek)) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    if (!matchupDetailsLimiter.allow(`matchup:${user.id}`)) return jsonError(c, "RATE_LIMITED", 429);
    const matchup = await lookupEspnMatchup({ league: event.league, startsAt: event.starts_at, awayTeam: event.away_team, homeTeam: event.home_team }, { cache: dependencies.matchupCache, fetcher: dependencies.matchupFetcher, cacheScope: dependencies.matchupCacheScope });
    if (matchup.status === "upstream-unavailable") return jsonError(c, "ESPN_UNAVAILABLE", 503);
    if (matchup.status === "not-found") return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    return c.json(EspnMatchupResponse.parse(matchup.matchup));
  }));

  /** D1 supplies only canonical public offers; the PoolDO read inside this handler is the access boundary. */
  app.get("/api/p/:slug/odds", (c) => memberRead(c, async (user) => {
    const slug = c.req.param("slug");
    if (!slug) return jsonError(c, "INVALID_REQUEST");
    ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    await dependencies.beforeOddsRead?.();
    const league = c.req.query("league"); const market = c.req.query("market"); const date = c.req.query("date");
    const clauses = ["e.status = 'scheduled'", "e.starts_at > ?"]; const values: string[] = [contestClock.now().toISOString()];
    if (league === "nfl" || league === "ncaaf") { clauses.push("e.league = ?"); values.push(league); }
    if (market === "spread" || market === "total" || market === "moneyline") { clauses.push("o.market = ?"); values.push(market); }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) { clauses.push("substr(e.starts_at, 1, 10) = ?"); values.push(date); }
    const [offersResult, ingestionResult] = await dependencies.db.batch([
      dependencies.db.prepare(`SELECT e.id, e.league, e.home_team, e.away_team, e.starts_at, o.market, o.canonical_book, o.retrieved_at, o.offer_version, o.payload_json FROM sports_event e JOIN market_offer o ON o.event_id = e.id WHERE ${clauses.join(" AND ")} ORDER BY e.starts_at, e.id, o.market`).bind(...values),
      dependencies.db.prepare("SELECT last_polled_at, last_success_at, last_error FROM odds_ingestion WHERE provider = 'odds' LIMIT 1")
    ]);
    type BoardOfferRow = { id: string; league: string; home_team: string; away_team: string; starts_at: string; market: string; canonical_book: string; retrieved_at: string; offer_version: string; payload_json: string };
    const offers = offersResult.results as BoardOfferRow[];
    const ingestion = ingestionResult.results.length === 1 ? ingestionResult.results[0] as { last_polled_at: string | null; last_success_at: string | null; last_error: string | null } : undefined;
    const now = contestClock.now();
    const decoded = offers.map((offer) => {
      try { return { offer, payload: decodeStoredOffer(offer.payload_json, { market: offer.market as "spread" | "total" | "moneyline", canonicalBook: offer.canonical_book, homeTeam: offer.home_team, awayTeam: offer.away_team }) }; }
      catch { return null; }
    });
    // Browsing is not wager authority. Retain valid last-known offers without hiding
    // unrelated games, but never expose bytes lacking successful-ingestion provenance.
    const visible = decoded.filter((item): item is NonNullable<typeof item> => item !== null
      && ingestion?.last_success_at != null
      && Date.parse(ingestion.last_success_at) >= Date.parse(item.offer.retrieved_at));
    const allFresh = visible.every(({ offer }) => !offerIsStale(offer.retrieved_at, now));
    const boardIsCurrent = visible.length > 0 && !ingestion?.last_error && allFresh;
    const rows = visible.map(({ offer, payload }) => {
      return { eventId: offer.id, league: offer.league, homeTeam: offer.home_team, awayTeam: offer.away_team, startsAt: offer.starts_at, market: offer.market, canonicalBook: offer.canonical_book, retrievedAt: offer.retrieved_at, offerVersion: offer.offer_version, policyVersion: payload.policyVersion, outcomes: payload.outcomes };
    });
    const status = ingestion?.last_error ? "provider-error" : boardIsCurrent ? "current" : visible.length > 0 && !allFresh ? "stale" : "no-offer";
    const message = status === "current" ? "Odds are up to date." : status === "stale" ? "Showing last-known odds. Fresh odds are required before a bet can be accepted." : status === "provider-error" ? "Odds refresh is unavailable. Showing last-known odds where available; fresh odds are required before acceptance." : "No current odds are available.";
    return c.json(OddsBoardResponse.parse({ offers: rows, feed: { status, message, lastPolledAt: ingestion?.last_polled_at ?? null, lastSuccessAt: ingestion?.last_success_at ?? null } }));
  }));

  const wager = (kind: "straight" | "teasers" | "parlays", quote: boolean) => (c: Context) => mutation(c, async (user) => {
    const quoteSchema = kind === "straight" ? straightWagerQuoteRequest : kind === "teasers" ? teaserWagerQuoteRequest : parlayWagerQuoteRequest;
    const placementSchema = kind === "straight" ? straightWagerPlacementRequest : kind === "teasers" ? teaserWagerPlacementRequest : parlayWagerPlacementRequest;
    let body: unknown;
    try { body = await c.req.json(); }
    catch { return jsonError(c, "INVALID_REQUEST"); }
    const parsed = (quote ? quoteSchema : placementSchema).safeParse(body);
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    let slug: string;
    try { slug = normalizeSlug(c.req.param("slug") ?? ""); }
    catch { return jsonError(c, "INVALID_REQUEST"); }
    // Only validated requests may produce incidents; aliases share one cooldown scope.
    c.set("wagerAlertScope", slug);
    const data = parsed.data as any;
    if (!quote) {
      const command = kind === "straight"
        ? { type: "PlaceStraightWager" as const, commandId: data.commandId, actorId: user.id, wagerId: data.wagerId, quoteKey: data.quoteKey, quotedCommandVersion: data.quotedCommandVersion, seasonId: data.seasonId, riskMicros: data.riskMicros, acceptedOdds: data.acceptedOdds, rulesetVersion: data.rulesetVersion, leg: data.leg }
        : kind === "teasers"
          ? { type: "PlaceTeaserWager" as const, commandId: data.commandId, actorId: user.id, wagerId: data.wagerId, quoteKey: data.quoteKey, quotedCommandVersion: data.quotedCommandVersion, seasonId: data.seasonId, riskMicros: data.riskMicros, acceptedOdds: data.acceptedOdds, teaserPoints: data.teaserPoints, rulesetVersion: data.rulesetVersion, legs: data.legs }
          : { type: "PlaceParlayWager" as const, commandId: data.commandId, actorId: user.id, wagerId: data.wagerId, quoteKey: data.quoteKey, quotedCommandVersion: data.quotedCommandVersion, seasonId: data.seasonId, riskMicros: data.riskMicros, acceptedOdds: data.acceptedOdds, rulesetVersion: data.rulesetVersion, legs: data.legs };
      const replay = await router.send(slug, { type: "ProbePlacementReplay", commandId: crypto.randomUUID(), actorId: user.id, placement: command });
      if (replay.replayed === true) return c.json(replay.response);
      if (dependencies.refreshPlacementOdds) {
        if (!placementRefreshLimiter.allow(user.id)) return jsonError(c, "RATE_LIMITED", 429);
        const legs = command.type === "PlaceStraightWager" ? [command.leg] : command.legs;
        const leagues = [...new Set<League>(legs.map((leg: { league: League }) => leg.league))];
        let liveEvents: ProviderEvent[] | void = undefined;
        try { liveEvents = await dependencies.refreshPlacementOdds(leagues); }
        catch { report(c, { kind: "odds_update", scope: "global" }); console.warn({ event: "placement_odds_refresh_failed", fallback: "stored_offer_checks" }); }
        // Confirmed drift is not a provider failure and must never be swallowed.
        if (liveEvents) revalidateLiveWagerOffers(command, liveEvents, contestClock.now());
      }
      return c.json(await router.send(slug, command));
    }
    const semantic = kind === "straight"
      ? { wagerId: data.wagerId, seasonId: data.seasonId, riskMicros: data.riskMicros, rulesetVersion: data.rulesetVersion, leg: data.leg, actorId: user.id }
      : kind === "teasers"
        ? { wagerId: data.wagerId, seasonId: data.seasonId, riskMicros: data.riskMicros, teaserPoints: data.teaserPoints, rulesetVersion: data.rulesetVersion, legs: data.legs, actorId: user.id }
        : { wagerId: data.wagerId, seasonId: data.seasonId, riskMicros: data.riskMicros, rulesetVersion: data.rulesetVersion, legs: data.legs, actorId: user.id };
    const fingerprint = quoteRequestFingerprint(semantic);
    try { return c.json(await router.send(slug, { type: "ReplayWagerQuote", commandId: data.quoteKey, actorId: user.id, identity: { actorId: user.id, quoteKey: data.quoteKey, fingerprint } })); }
    catch (error) { if (!(error instanceof Error) || error.message !== "QUOTE_NOT_FOUND") throw error; }
    const common = { commandId: "quote-seed", actorId: user.id, wagerId: data.wagerId, quoteKey: data.quoteKey, quotedCommandVersion: "0", seasonId: data.seasonId, riskMicros: data.riskMicros, acceptedOdds: 100, rulesetVersion: data.rulesetVersion };
    const seed = kind === "straight" ? { ...common, type: "PlaceStraightWager" as const, leg: data.leg }
      : kind === "teasers" ? { ...common, type: "PlaceTeaserWager" as const, teaserPoints: data.teaserPoints, legs: data.legs }
      : { ...common, type: "PlaceParlayWager" as const, legs: data.legs };
    let canonical: any;
    try { canonical = await canonicalizeWagerQuote(dependencies.db, seed, contestClock.now()); }
    catch (error) {
      if (!dependencies.refreshPlacementOdds || !(error instanceof Error) || !["MARKET_STALE", "MARKET_UNAVAILABLE"].includes(error.message)) throw error;
      const legs = seed.type === "PlaceStraightWager" ? [seed.leg] : seed.legs;
      const eventIds = [...new Set<string>(legs.map((leg: { eventId: string }) => leg.eventId))];
      const events = await dependencies.db.prepare(`SELECT DISTINCT league FROM sports_event WHERE provider_event_id IN (${eventIds.map(() => "?").join(",")})`).bind(...eventIds).all<{ league: League }>();
      const leagues = events.results.map(({ league }) => league).filter((league) => league === "nfl" || league === "ncaaf");
      if (!leagues.length) throw error;
      if (!placementRefreshLimiter.allow(user.id)) return jsonError(c, "RATE_LIMITED", 429);
      let liveEvents: ProviderEvent[] | void = undefined;
      try { liveEvents = await dependencies.refreshPlacementOdds(leagues); }
      catch { report(c, { kind: "odds_update", scope: "global" }); throw error; }
      // A refresh must actually publish fresh, valid evidence. Changed versions still
      // require another review; never quote stale inputs just to reach placement.
      canonical = await canonicalizeWagerQuote(dependencies.db, seed, contestClock.now());
      // Superseded publication can leave fresh cached bytes behind. Live evidence,
      // including an empty result, must still veto unavailable or changed terms.
      if (liveEvents !== undefined) revalidateLiveWagerOffers(canonical, liveEvents, contestClock.now());
    }
    if (!quoteRequestMatchesCanonical(data, canonical)) throw new QuoteLineChangedError();
    const view = ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    const snapshot = kind === "straight"
      ? { quoteKey: data.quoteKey, seasonId: canonical.seasonId, ownerMemberId: user.id, riskMicros: canonical.riskMicros, acceptedOdds: canonical.acceptedOdds, rulesetVersion: canonical.rulesetVersion, leg: canonical.leg, commandVersion: view.commandVersion }
      : { quoteKey: data.quoteKey, seasonId: canonical.seasonId, ownerMemberId: user.id, riskMicros: canonical.riskMicros, acceptedOdds: canonical.acceptedOdds, ...(kind === "teasers" ? { teaserPoints: canonical.teaserPoints } : {}), rulesetVersion: canonical.rulesetVersion, legs: canonical.legs, commandVersion: view.commandVersion };
    const snapshotSchema = kind === "straight" ? straightWagerQuoteSnapshot : kind === "teasers" ? teaserWagerQuoteSnapshot : parlayWagerQuoteSnapshot;
    const projectionParsed: any = snapshotSchema.parse(snapshot);
    const projection = { ...projectionParsed, wagerId: data.wagerId, actorId: user.id, fingerprint };
    const type = kind === "straight" ? "QuoteStraightWager" : kind === "teasers" ? "QuoteTeaserWager" : "QuoteParlayWager";
    return c.json(await router.send(slug, { type, commandId: data.quoteKey, actorId: user.id, projection, identity: { actorId: user.id, quoteKey: data.quoteKey, fingerprint } } as any));
  });
  app.get("/api/p/:slug/matchups/:eventId/box", (c) => memberRead(c, async (user) => {
    const slug = c.req.param("slug"); const eventId = c.req.param("eventId");
    if (!slug || !eventId) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    /** Live and finished events both serve box state, so unlike the details route the DB status is not a filter here. */
    const event = await dependencies.db.prepare("SELECT id, league, home_team, away_team, starts_at FROM sports_event WHERE id = ?").bind(eventId).first<{ id: string; league: string; home_team: string; away_team: string; starts_at: string }>();
    const activeWeek = weekStartOf(contestClock.now()).toISOString();
    if (!event || (event.league !== "nfl" && event.league !== "ncaaf") || !inWeek(event.starts_at, activeWeek)) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    if (!matchupDetailsLimiter.allow(`matchup:${user.id}`)) return jsonError(c, "RATE_LIMITED", 429);
    const box = await lookupEspnBoxScore({ league: event.league, startsAt: event.starts_at, awayTeam: event.away_team, homeTeam: event.home_team }, { cache: dependencies.matchupCache, fetcher: dependencies.matchupFetcher, cacheScope: dependencies.matchupCacheScope });
    if (box.status === "upstream-unavailable") return jsonError(c, "ESPN_UNAVAILABLE", 503);
    if (box.status === "not-found") return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    /** Closing lines persist in market_offer after kickoff, so the strip works pregame and live. */
    const offerRows = (await dependencies.db.prepare("SELECT e.id, e.league, e.home_team, e.away_team, e.starts_at, o.market, o.canonical_book, o.retrieved_at, o.offer_version, o.payload_json FROM sports_event e JOIN market_offer o ON o.event_id = e.id WHERE e.id = ? ORDER BY o.market").bind(eventId).all<{ id: string; league: string; home_team: string; away_team: string; starts_at: string; market: string; canonical_book: string; retrieved_at: string; offer_version: string; payload_json: string }>()).results;
    const lines = offerRows.flatMap((offer) => {
      try {
        const payload = decodeStoredOffer(offer.payload_json, { market: offer.market as "spread" | "total" | "moneyline", canonicalBook: offer.canonical_book, homeTeam: offer.home_team, awayTeam: offer.away_team });
        return [{ eventId: offer.id, league: offer.league === "ncaaf" ? "ncaaf" as const : "nfl" as const, homeTeam: offer.home_team, awayTeam: offer.away_team, startsAt: offer.starts_at, market: offer.market as "spread" | "total" | "moneyline", canonicalBook: offer.canonical_book, retrievedAt: offer.retrieved_at, offerVersion: offer.offer_version, policyVersion: payload.policyVersion, outcomes: payload.outcomes }];
      } catch { return []; }
    });
    return c.json(EspnBoxScoreResponse.parse({ ...box.box, ...(lines.length ? { lines } : {}) }));
  }));
  app.get("/api/p/:slug/matchups/:eventId/exposure", (c) => memberRead(c, async (user) => {
    const slug = c.req.param("slug"); const eventId = c.req.param("eventId");
    if (!slug || !eventId) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
    const event = await dependencies.db.prepare("SELECT id, league, home_team, away_team, starts_at FROM sports_event WHERE id = ?").bind(eventId).first<{ id: string; league: string; home_team: string; away_team: string; starts_at: string }>();
    const activeWeek = weekStartOf(contestClock.now()).toISOString();
    if (!event || (event.league !== "nfl" && event.league !== "ncaaf") || !inWeek(event.starts_at, activeWeek)) return jsonError(c, "MATCHUP_NOT_AVAILABLE", 404);
    if (!matchupDetailsLimiter.allow(`matchup:${user.id}`)) return jsonError(c, "RATE_LIMITED", 429);
    /** Every leg on this event is revealed by now (started games reveal other members' legs), so attribution is complete. */
    const activity = ReadActivity.parse(await router.send(slug, { type: "ReadActivity", commandId: crypto.randomUUID(), actorId: user.id }));
    const wagers = activity.activity.wagers.filter((wager) => (wager.legs ?? []).some((leg) => leg.eventId === eventId));
    return c.json(PoolExposureResponse.parse({ eventId, wagers }));
  }));
  app.post("/api/p/:slug/wagers/straight/quote", wager("straight", true));
  app.post("/api/p/:slug/wagers/straight/place", wager("straight", false));
  app.post("/api/p/:slug/wagers/teasers/quote", wager("teasers", true));
  app.post("/api/p/:slug/wagers/teasers/place", wager("teasers", false));
  app.post("/api/p/:slug/wagers/parlays/quote", wager("parlays", true));
  app.post("/api/p/:slug/wagers/parlays/place", wager("parlays", false));

  app.post("/api/pools",  (c) => mutation(c, async (user) => {
    const parsed = createPoolRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    if (!(await verifyTurnstile({ secret: dependencies.turnstileSecret, token: parsed.data.turnstileToken, action: "submit", remoteIp: clientIp(c), hostname: dependencies.turnstileExpectedHostname ?? new URL(c.req.url).hostname, fetcher: dependencies.fetcher, allowInsecureLocalAuth: dependencies.allowInsecureLocalAuth }))) return jsonError(c, "TURNSTILE_REJECTED", 403);
    if (!limiter.allow(`create:${user.id}:${clientIp(c)}`)) return jsonError(c, "RATE_LIMITED", 429);
    if (!(await (dependencies.entitlement ?? freeSeasonEntitlement).mayCreatePool(user.id)).allowed) return jsonError(c, "POOL_CREATION_NOT_ENTITLED", 403);
    const record = await registry.create({ slug: parsed.data.slug, creatorId: user.id, creatorName: parsed.data.creatorName ?? user.name, poolName: parsed.data.poolName, password: parsed.data.password, poolType: parsed.data.poolType, idempotencyKey: parsed.data.idempotencyKey });
    if (record.status === "initializing") return jsonError(c, "POOL_INITIALIZING", 503);
    return c.json(record, record.status === "ready" ? 201 : 503);
  }));

  app.post("/api/p/:slug/join", (c) => mutation(c, async (user) => {
    const parsed = joinPoolRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    const key = `join:${c.req.param("slug")}:${user.id}:${clientIp(c)}`;
    if (!limiter.allow(key)) return jsonError(c, "RATE_LIMITED", 429);
    if (!(await verifyTurnstile({ secret: dependencies.turnstileSecret, token: parsed.data.turnstileToken, action: "submit", remoteIp: clientIp(c), hostname: dependencies.turnstileExpectedHostname ?? new URL(c.req.url).hostname, fetcher: dependencies.fetcher, allowInsecureLocalAuth: dependencies.allowInsecureLocalAuth }))) return jsonError(c, "TURNSTILE_REJECTED", 403);
    const slug = c.req.param("slug");
    const result = await router.send(slug, { type: "JoinPool", commandId: parsed.data.idempotencyKey, actorId: user.id, displayName: parsed.data.displayName ?? user.name, password: parsed.data.password });
    if (result.joined === true && result.replayed !== true && poolNotifier) {
      const view = await notificationDirectory(slug, user.id);
      const commissioner = await dependencies.db.prepare("SELECT email FROM user WHERE id = ?").bind(view.pool.commissionerId).first<{ email: string }>();
      if (commissioner?.email) { try { await poolNotifier.notifyPoolJoin({ to: commissioner.email, poolName: view.pool.name, memberName: parsed.data.displayName ?? user.name }); } catch { logNotificationFailure("pool_join"); } }
    }
    limiter.reset(key);
    return c.json(result);
  }));

  app.post("/api/p/:slug/nickname", (c) => mutation(c, async (user) => {
    const parsed = updateMemberNicknameRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "UpdateMemberNickname", commandId: parsed.data.idempotencyKey, actorId: user.id, displayName: parsed.data.displayName }));
  }));

  app.post("/api/p/:slug/admin/settings", (c) => mutation(c, async (user) => {
    const parsed = updatePoolSettingsRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    if (parsed.data.password !== undefined && !(await dependencies.recentlyAuthenticated?.(c.req.raw, user))) return jsonError(c, "RECENT_AUTH_REQUIRED", 403);
    return c.json(await router.send(c.req.param("slug"), { type: "UpdatePoolSettings", commandId: parsed.data.idempotencyKey, actorId: user.id, ...(parsed.data.poolName === undefined ? {} : { poolName: parsed.data.poolName }), ...(parsed.data.password === undefined ? {} : { password: parsed.data.password }), ...(parsed.data.signupsOpen === undefined ? {} : { signupsOpen: parsed.data.signupsOpen }), ...(parsed.data.maxSideBet === undefined ? {} : { maxSideBetMicros: (BigInt(parsed.data.maxSideBet) * MICROS_PER_UNIT).toString() }), ...(parsed.data.commissionerNotice === undefined ? {} : { commissionerNotice: parsed.data.commissionerNotice }), ...(parsed.data.commissionerRules === undefined ? {} : { commissionerRules: parsed.data.commissionerRules }) }));
  }));

  app.post("/api/p/:slug/admin/orders/quote", (c) => mutation(c, async (user) => {
    const parsed = shareOrderQuoteRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "QuoteShareOrder", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: parsed.data.seasonId, memberId: parsed.data.memberId, mode: parsed.data.mode, amountMicros: parsed.data.amountMicros }));
  }));
  app.post("/api/p/:slug/admin/orders/execute", (c) => mutation(c, async (user) => {
    const parsed = executeShareOrderRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    const slug = c.req.param("slug");
    const result = await router.send(slug, { type: "ExecuteShareOrder", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: parsed.data.seasonId, memberId: parsed.data.memberId, mode: parsed.data.mode, amountMicros: parsed.data.amountMicros, quote: parsed.data.quote, reason: parsed.data.reason });
    if (result.replayed !== true && poolNotifier && typeof result.sharesMicros === "string" && typeof result.valueMicros === "string") {
      try {
        const view = ReadPoolView.parse(await router.send(slug, { type: "ReadPoolView", commandId: crypto.randomUUID(), actorId: user.id }));
        const recipient = await dependencies.db.prepare("SELECT email FROM user WHERE id = ?").bind(parsed.data.memberId).first<{ email: string }>();
        if (recipient?.email) await poolNotifier.notifyShareOrderFulfilled({ to: recipient.email, poolName: view.pool.name, sharesMicros: result.sharesMicros, valueMicros: result.valueMicros });
      } catch { logNotificationFailure("share_order_fulfilled"); }
    }
    return c.json(result);
  }));

  app.post("/api/p/:slug/admin/orders/:orderId/reverse", (c) => mutation(c, async (user) => {
    const parsed = reverseShareOrderRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    if (!(await dependencies.recentlyAuthenticated?.(c.req.raw, user))) return jsonError(c, "RECENT_AUTH_REQUIRED", 403);
    return c.json(await router.send(c.req.param("slug"), { type: "ReverseShareOrder", commandId: parsed.data.idempotencyKey, actorId: user.id, orderId: c.req.param("orderId"), reason: parsed.data.reason }));
  }));
  app.post("/api/p/:slug/admin/transfer", (c) => mutation(c, async (user) => {
    const parsed = transferCommissionerRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    if (!(await dependencies.recentlyAuthenticated?.(c.req.raw, user))) return jsonError(c, "RECENT_AUTH_REQUIRED", 403);
    const slug = c.req.param("slug");
    const result = await router.send(slug, { type: "TransferCommissioner", commandId: parsed.data.idempotencyKey, actorId: user.id, memberId: parsed.data.memberId, reason: parsed.data.reason });
    if (result.transferred === true && result.replayed !== true && poolNotifier) {
      const view = await notificationDirectory(slug, user.id);
      const newCommissioner = view.members.find((member) => member.memberId === parsed.data.memberId);
      const formerCommissioner = view.members.find((member) => member.memberId === user.id);
      const [newRecipient, formerRecipient] = await Promise.all([
        dependencies.db.prepare("SELECT email FROM user WHERE id = ?").bind(parsed.data.memberId).first<{ email: string }>(),
        dependencies.db.prepare("SELECT email FROM user WHERE id = ?").bind(user.id).first<{ email: string }>()
      ]);
      const details = { poolName: view.pool.name, formerCommissionerName: formerCommissioner?.displayName ?? user.name, newCommissionerName: newCommissioner?.displayName ?? parsed.data.memberId };
      if (newRecipient?.email) { try { await poolNotifier.notifyCommissionerTransfer({ to: newRecipient.email, ...details, recipient: "new" }); } catch { logNotificationFailure("commissioner_transfer"); } }
      if (formerRecipient?.email) { try { await poolNotifier.notifyCommissionerTransfer({ to: formerRecipient.email, ...details, recipient: "former" }); } catch { logNotificationFailure("commissioner_transfer"); } }
    }
    return c.json(result);
  }));
  for (const action of ["suspend", "restore"] as const) app.post(`/api/p/:slug/admin/members/:memberId/${action}`, (c) => mutation(c, async (user) => {
    const parsed = memberStatusRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: action === "suspend" ? "SuspendMember" : "RestoreMember", commandId: parsed.data.idempotencyKey, actorId: user.id, memberId: c.req.param("memberId") }));
  }));
  app.post("/api/p/:slug/admin/corrections/:wagerId/void", (c) => mutation(c, async (user) => {
    const parsed = voidWagerRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "VoidWager", commandId: parsed.data.idempotencyKey, actorId: user.id, wagerId: c.req.param("wagerId"), reason: parsed.data.reason }));
  }));
  app.post("/api/p/:slug/admin/corrections/:wagerId/regrade", (c) => mutation(c, async (user) => {
    const parsed = regradeWagerRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "RegradeWager", commandId: parsed.data.idempotencyKey, actorId: user.id, wagerId: c.req.param("wagerId"), reason: parsed.data.reason, correctedResults: parsed.data.correctedResults }));
  }));
  app.post("/api/p/:slug/admin/history/:seasonId/annotations", (c) => mutation(c, async (user) => {
    const parsed = seasonAnnotationRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "CreateSeasonAnnotation", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId"), text: parsed.data.text }));
  }));

  app.post("/api/p/:slug/admin/seasons", (c) => mutation(c, async (user) => {
    const parsed = createSeasonRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "CreateSeason", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: parsed.data.seasonId, label: parsed.data.label, ...(parsed.data.defaultOrder === undefined ? {} : { defaultOrder: parsed.data.defaultOrder }), ...(parsed.data.nflSeasonYear === undefined ? {} : { nflSeasonYear: parsed.data.nflSeasonYear }) }));
  }));
  app.post("/api/p/:slug/admin/seasons/:seasonId/open", (c) => mutation(c, async (user) => {
    const parsed = seasonCommandRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "OpenSeason", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId") }));
  }));
  app.post("/api/p/:slug/admin/seasons/:seasonId/abandon", (c) => mutation(c, async (user) => {
    const parsed = abandonSurvivorDraftRequest.safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "AbandonSurvivorDraft", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId"), reason: parsed.data.reason }));
  }));
  app.post("/api/p/:slug/admin/seasons/:seasonId/super-bowl/confirm", (c) => mutation(c, async (user) => {
    const parsed = seasonCommandRequest.extend({ eventId: z.string().min(1) }).safeParse(await c.req.json());
    if (!parsed.success) return jsonError(c, "INVALID_REQUEST");
    return c.json(await router.send(c.req.param("slug"), { type: "ConfirmSuperBowl", commandId: parsed.data.idempotencyKey, actorId: user.id, seasonId: c.req.param("seasonId"), eventId: parsed.data.eventId }));
  }));

}
