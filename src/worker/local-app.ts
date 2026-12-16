import type { Hono } from "hono";
import type { AppDependencies } from "./app";
import { isLoopbackHostname } from "../security/turnstile";
import { installLocalTestControls, LocalResponseBarrier, localFixtureControls } from "./test-controls";
import { installNflSeasonReplayControls } from "./nfl-season-replay";

export type LocalAppDependencies = Pick<AppDependencies, "db" | "pools"> & {
  projectionServiceToken?: string;
  nflSeasonReplay?: boolean;
  localMailbox: () => Promise<{ messages: Array<{ kind: "verification" | "password-reset"; to: string; token: string }> }>;
  resetLocalAuthLimiter: () => void;
};

const responseBarrier = new LocalResponseBarrier();

/** Installs deterministic fixture routes only into the loopback local composition. */
export function installLocalAppControls(app: Hono, dependencies: LocalAppDependencies): LocalResponseBarrier {
  app.use("/__local-test/*", async (c, next) => {
    const host = new URL(c.req.url).hostname;
    if (!isLoopbackHostname(host)) return c.json({ code: "NOT_FOUND" }, 404);
    await next();
  });
  if (dependencies.nflSeasonReplay) {
    installNflSeasonReplayControls(app, dependencies.db, dependencies.pools);
    return responseBarrier;
  }
  const controls = localFixtureControls(dependencies.db, dependencies.pools, dependencies.projectionServiceToken);
  controls.mailbox = dependencies.localMailbox;
  controls.resetAuthLimiter = dependencies.resetLocalAuthLimiter;
  controls.responseBarrier = responseBarrier;
  installLocalTestControls(app, controls);
  return responseBarrier;
}
