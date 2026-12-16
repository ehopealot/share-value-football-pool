import { createAuthBoundary } from "./auth";
import { authenticatedUserFromSession, sessionIsRecentForUser } from "./auth/session";
import { DevelopmentMailbox } from "./auth/development-mailbox";
import { createWorkerApp } from "./worker/app";
import { installLocalAppControls } from "./worker/local-app";
import { LocalPlacementOddsProvider, refreshLocalFixtures } from "./worker/test-controls";
import { OddsIngestion } from "./odds/ingestion";
import type { League } from "./odds/types";
import { RateLimiter } from "./security/rate-limit";
import { createAuthAbuseGuard, isLoopbackHostname } from "./security/turnstile";
import { consumeProjectionQueue } from "./worker/queue";
import { handleInternalSettlement } from "./worker/internal-settlement";
import { backupConfigured, runBackupCron } from "./worker/backup-cron";
import type { Env } from "./index";
import type { EspnMatchupCache } from "./services/espn-matchup";
import { jobAttemptKey, recordJobStatus } from "./worker/job-status";
import { replayClock } from "./platform/local-replay-clock";

const authLimiter = new RateLimiter(5);
// A replay signs up and signs in four distinct browser sessions from the same loopback IP.
const replayAuthLimiter = new RateLimiter(8);
const poolMutationLimiter = new RateLimiter();
const matchupDetailsLimiter = new RateLimiter(30, 60_000);
const developmentMailbox = new DevelopmentMailbox();
export { PoolDO } from "./durable/local-pool-do";

type LocalEnv = Env & { NFL_SEASON_REPLAY?: string };

const localWorker: ExportedHandler<LocalEnv> = {
  async fetch(request, env, ctx): Promise<Response> {
    const nflSeasonReplay = env.NFL_SEASON_REPLAY === "1";
    const loopback = isLoopbackHostname(new URL(request.url).hostname);
    if (!nflSeasonReplay) {
      const internalSettlement = await handleInternalSettlement(request, env);
      if (internalSettlement) return internalSettlement;
    }
    if (!env.BETTER_AUTH_SECRET) return Response.json({ code: "AUTH_CONFIGURATION_UNAVAILABLE" }, { status: 503 });
    const auth = createAuthBoundary({ db: env.DB, baseURL: new URL(request.url).origin, secret: env.BETTER_AUTH_SECRET, emailSender: developmentMailbox, autoVerifyEmail: true });
    const oddsDependencies = nflSeasonReplay
      ? {
        contestClock: await replayClock(env.DB),
        // The fixture provides canonical sport facts, not ESPN payloads.
        matchupFetcher: async () => new Response(null, { status: 503 })
      }
      : {
        beforeOddsRead: () => refreshLocalFixtures(env.DB),
        async refreshPlacementOdds(leagues: League[]) {
          const provider = new LocalPlacementOddsProvider(env.DB);
          if (!await provider.configured()) return;
          return (await new OddsIngestion(env.DB, provider).poll({ placementLeagues: leagues })).placementEvents;
        }
      };
    const turnstileSecret = nflSeasonReplay ? undefined : env.TURNSTILE_SECRET_KEY;
    const app = createWorkerApp({
      db: env.DB, pools: env.POOL_DO, commandAuthenticatorKey: env.POOL_COMMAND_AUTHENTICATOR_KEY,
      turnstileSecret,
      authHandler: auth.handler, limiter: poolMutationLimiter,
      authAbuseGuard: createAuthAbuseGuard({ secret: turnstileSecret, allowInsecureLocalAuth: true, limiter: nflSeasonReplay && loopback ? replayAuthLimiter : authLimiter }),
      allowInsecureLocalAuth: true, queue: env.POOL_EVENTS, spaAssets: env.ASSETS,
      survivorCreationEnabled: nflSeasonReplay && loopback,
      oddsConfigured: false, backupConfigured: !nflSeasonReplay && backupConfigured(env),
      opsOperatorUserIds: env.OPS_OPERATOR_USER_IDS, opsServiceToken: env.OPS_SERVICE_TOKEN,
      matchupDetailsLimiter, matchupCache: (caches as unknown as { default: EspnMatchupCache }).default,
      matchupCacheScope: env.CF_VERSION_METADATA?.id ?? "local", ...oddsDependencies,
      async currentUser(sessionRequest) {
        const host = new URL(sessionRequest.url).hostname;
        const user = !nflSeasonReplay && isLoopbackHostname(host) ? sessionRequest.headers.get("x-local-test-user") : null;
        if (user) return { id: user, name: user };
        return authenticatedUserFromSession(await auth.api.getSession({ headers: sessionRequest.headers }));
      },
      async recentlyAuthenticated(sessionRequest, user) { return sessionIsRecentForUser(await auth.api.getSession({ headers: sessionRequest.headers }), user.id); }
    });
    const responseBarrier = installLocalAppControls(app, {
      db: env.DB, pools: env.POOL_DO, nflSeasonReplay,
      localMailbox: async () => ({ messages: developmentMailbox.messages.map(({ kind, to, token }) => ({ kind, to, token })) }),
      resetLocalAuthLimiter: () => authLimiter.clear(), projectionServiceToken: env.POOL_PROJECTION_SERVICE_TOKEN
    });
    const response = await app.fetch(request, env, ctx);
    return responseBarrier.apply(request, response);
  },
  scheduled(event, env, ctx) {
    if (env.NFL_SEASON_REPLAY === "1") return;
    // Resend season reminders are intentionally not composed in the local Worker.
    if (backupConfigured(env)) {
      const scheduledAt = new Date(typeof event.scheduledTime === "number" ? event.scheduledTime : Date.now());
      const attemptKey = jobAttemptKey(scheduledAt);
      ctx.waitUntil(runBackupCron({ db: env.DB, pools: env.POOL_DO, bucket: env.BACKUPS, encryptionKey: env.BACKUP_ENCRYPTION_KEY, backupServiceToken: env.POOL_BACKUP_SERVICE_TOKEN }, async (outcome) => {
        const observedAt = new Date().toISOString();
        await recordJobStatus(env.DB, { jobKind: "backup", attemptKey, status: outcome.status, safeCategory: outcome.safeCategory, observedAt, ...(outcome.status === "success" ? { successfulAt: observedAt } : {}) });
      }));
    }
  },
  queue(batch, env, ctx) { ctx.waitUntil(consumeProjectionQueue(batch, { db: env.DB, pools: env.POOL_DO, projectionServiceToken: env.POOL_PROJECTION_SERVICE_TOKEN })); }
};
export default localWorker;
