import type { PoolType } from "../contracts/commands";

export interface InitializePoolInput {
  poolId: string;
  slug: string;
  creatorId: string;
  creatorName: string;
  poolName: string;
  poolType?: PoolType;
  password: string;
  commandId: string;
}

export interface PoolCommandClient {
  initializePool(input: InitializePoolInput): Promise<{ commandVersion: string }>;
}

/** A lost reply does not prove the DO failed to initialize. */
export class PoolInitializationUnavailable extends Error {}

/** Worker-to-DO command transport. Worker routes own creator authentication and entitlement; the DO owns command validation, idempotency, and mutation. */
export class DurablePoolCommandClient implements PoolCommandClient {
  constructor(private readonly pools: DurableObjectNamespace) {}

  async initializePool(input: InitializePoolInput): Promise<{ commandVersion: string }> {
    let response: Response;
    let body: { commandVersion?: string; code?: string } | null;
    try {
      response = await this.pools.get(this.pools.idFromName(input.poolId)).fetch("https://pool.internal/command", {
        method: "POST",
        body: JSON.stringify({ type: "InitializePool", ...input })
      });
      body = await response.json();
    } catch { throw new PoolInitializationUnavailable(); }
    if (response.ok && typeof body?.commandVersion === "string" && /^(?:0|[1-9]\d*)$/.test(body.commandVersion)) return { commandVersion: body.commandVersion };
    if (response.status < 500 && body?.code && ["INVALID_COMMAND", "POOL_ALREADY_INITIALIZED", "IDEMPOTENCY_CONFLICT"].includes(body.code)) throw new Error(body.code);
    throw new PoolInitializationUnavailable();
  }
}
