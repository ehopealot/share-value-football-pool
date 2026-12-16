import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { localE2eClientBuildEnvironment } from "../../scripts/e2e-client-build";
import { availableLoopbackPort } from "../../scripts/network-port";
import { cleanupOwnedResources, createOwnerControl, installOwnedSignalCleanup, runOwnedProcess, stopOwnedProcess } from "../../scripts/owned-process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";

type LocalWorker = { baseURL: string; mailbox: () => Promise<Array<{ kind: "verification" | "password-reset"; to: string; token: string }>>; resetAuthLimiter: () => Promise<void>; triggerAlarm: (poolSlug: string) => Promise<void> };
const COMMAND_TIMEOUT_MS = 90_000;
const READINESS_TIMEOUT_MS = 60_000;
const require = createRequire(import.meta.url);
const resolveWrangler = () => require.resolve("wrangler");
const ringBuffer = (stream: NodeJS.ReadableStream | null, limit = 64 * 1024) => { let output = ""; let truncated = false; stream?.on("data", (chunk: Buffer | string) => { output += String(chunk); if (output.length > limit) { output = output.slice(-limit); truncated = true; } }); return () => `${truncated ? "[truncated]\n" : ""}${output}`; };
const run = (command: string, args: string[], environment: NodeJS.ProcessEnv = process.env) => runOwnedProcess(command, args, COMMAND_TIMEOUT_MS, "inherit", {}, environment);
export const stop = stopOwnedProcess;

/** The Playwright fixture and opt-in owner harness intentionally share this lifecycle. */
export async function runLocalWorkerOwner(use: (worker: LocalWorker) => Promise<void>, options: { nflSeasonReplay?: boolean } = {}) {
  const persistence = await mkdtemp(join(tmpdir(), "share-value-pool-owned-e2e-"));
  const port = await availableLoopbackPort();
  const control = createOwnerControl();
  const e2eEnvironment = localE2eClientBuildEnvironment(process.env);
  let child: ChildProcess | undefined;
  let primary: unknown;
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= (async () => {
    if (control.enabled) { await control.cleanupEntered(); if (control.holdCleanup) await control.waitForCleanupHold(); if (!control.failBeforeReady) await control.waitForRelease(); }
    await cleanupOwnedResources({ child, primary, label: "local Worker", stop, remove: () => rm(persistence, { recursive: true, force: true }) });
    if (control.enabled) await control.settled();
  })();
  const signalCleanup = installOwnedSignalCleanup({ cleanup });
  try {
    await run(process.execPath, [resolveWrangler(), "d1", "migrations", "apply", "DB", "--local", "--persist-to", persistence, "--config", "wrangler.local.jsonc", "--env-file", "/dev/null"], e2eEnvironment);
    child = spawn(process.execPath, [resolveWrangler(), "dev", "--local", "--env-file", "/dev/null", `--port=${port}`, "--persist-to", persistence, "--config", "wrangler.local.jsonc", "--var", "BETTER_AUTH_SECRET:local-e2e-auth-secret-with-32-characters", "--var", "POOL_COMMAND_AUTHENTICATOR_KEY:local-e2e-command-authenticator", "--var", "POOL_PROJECTION_SERVICE_TOKEN:local-e2e-projection-token", ...(options.nflSeasonReplay ? ["--var", "NFL_SEASON_REPLAY:1"] : [])], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: e2eEnvironment });
    const stdout = ringBuffer(child.stdout); const stderr = ringBuffer(child.stderr); const baseURL = `http://127.0.0.1:${port}`;
    if (!child.pid) throw new Error("local Worker did not provide a child PID before owner publication");
    const childState: { error?: Error; exit?: { code: number | null; signal: NodeJS.Signals | null } } = {};
    child.once("error", (error) => { childState.error = error; });
    child.once("exit", (code, signal) => { childState.exit = { code, signal }; });
    await control.resourceCreated({ pid: process.pid, pgid: child.pid, persistence });
    control.throwIfFailBeforeReady();
    const deadline = Date.now() + READINESS_TIMEOUT_MS; let ready = false; let status = "starting";
    const throwIfChildFailed = () => {
      const error = childState.error as Error | undefined;
      if (error) throw new Error(`local Worker readiness failed: child error ${error.message}; baseURL=${baseURL}; deadline=${new Date(deadline).toISOString()}; status=${status}\nstdout:\n${stdout()}\nstderr:\n${stderr()}`);
      const exit = childState.exit as { code: number | null; signal: NodeJS.Signals | null } | undefined;
      if (exit) throw new Error(`local Worker readiness failed: child exited ${exit.code ?? exit.signal ?? "unknown"}; baseURL=${baseURL}; deadline=${new Date(deadline).toISOString()}; status=${status}\nstdout:\n${stdout()}\nstderr:\n${stderr()}`);
    };
    while (Date.now() < deadline && !ready) {
      throwIfChildFailed();
      try { const response = await fetch(`${baseURL}/health/app`, { signal: AbortSignal.timeout(1_000) }); status = `HTTP ${response.status}`; ready = response.ok; }
      catch (error) { status = `fetch ${error instanceof Error ? error.name : "failed"}`; }
      throwIfChildFailed();
      if (!ready) await delay(100);
    }
    if (!ready) throw new Error(`local Worker did not become ready; baseURL=${baseURL}; deadline=${new Date(deadline).toISOString()}; status=${status}\nstdout:\n${stdout()}\nstderr:\n${stderr()}`);
    if (!options.nflSeasonReplay) {
      const seed = await fetch(`${baseURL}/__local-test/seed`, { method: "POST" });
      if (!seed.ok) throw new Error("local Worker fixture seed failed");
    }
    await control.ready({ pid: process.pid, pgid: child.pid!, persistence });
    if (control.enabled) await control.waitForCleanup();
    await use({ baseURL, mailbox: async () => (await (await fetch(`${baseURL}/__local-test/mailbox`)).json() as { messages: Array<{ kind: "verification" | "password-reset"; to: string; token: string }> }).messages, resetAuthLimiter: async () => { const response = await fetch(`${baseURL}/__local-test/reset-auth-limiter`, { method: "POST" }); if (!response.ok) throw new Error("local auth limiter reset failed"); }, triggerAlarm: async (poolSlug) => { const response = await fetch(`${baseURL}/__local-test/alarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ poolSlug, currentTime: new Date().toISOString() }) }); if (!response.ok) throw new Error("local projection alarm failed"); } });
  } catch (error) { primary = error; throw error; } finally { await signalCleanup.settled(); }
}

export const test = base.extend<{ worker: LocalWorker }, { build: void }>({
  build: [async ({}, use) => { const e2eEnvironment = localE2eClientBuildEnvironment(process.env); await run("npm", ["run", "build"], e2eEnvironment); await run("npm", ["run", "build:local", "--", "--env-file", "/dev/null"], e2eEnvironment); await use(); }, { scope: "worker" }],
  worker: async ({ build: _build }, use) => runLocalWorkerOwner(use),
});
type RunNflSeasonWorker = (use: (worker: Pick<LocalWorker, "baseURL">) => Promise<void>) => Promise<void>;
export const nflSeasonTest = test.extend<{ runNflSeasonWorker: RunNflSeasonWorker }>({
  runNflSeasonWorker: async ({ build: _build }, use) => {
    // A timed-out Playwright test can abandon its callback while a fetch is pending.
    // Release the owner independently and await process/persistence cleanup in teardown.
    let release!: () => void;
    const teardown = new Promise<void>(resolve => { release = resolve; });
    let active: Promise<void> | undefined;
    let closing = false;
    try {
      await use(async run => {
        if (active || closing) throw new Error("NFL replay owners must run sequentially");
        active = runLocalWorkerOwner(async worker => {
          if (!closing) await Promise.race([run(worker), teardown]);
        }, { nflSeasonReplay: true });
        try { await active; } finally { active = undefined; }
      });
    } finally {
      closing = true;
      release();
      await active;
    }
  }
});
export { expect };

if (process.env.OWNED_PROCESS_FIXTURE_HARNESS === "1") await runLocalWorkerOwner(async () => { await new Promise<void>(() => {}); });
