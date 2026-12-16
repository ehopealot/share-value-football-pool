/**
 * Vitest-only PoolDO Worker: tests use bindings/modules directly, so it omits fetch
 * dependencies, queue consumers, and crons. Its far-future grace covers only
 * post-command scheduling; driven due non-terminal alarms need future fixtures or deleteAlarm().
 */
export { PoolDO } from "../../src/durable/pool-do";
import { PoolDO as LocalPoolDO } from "../../src/durable/local-pool-do";

export class ReplayPoolDO extends LocalPoolDO {
  constructor(state: DurableObjectState, env: ConstructorParameters<typeof LocalPoolDO>[1]) {
    super(state, { ...env, NFL_SEASON_REPLAY: "1" });
  }
}

export default {
  fetch(): Response {
    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler;
