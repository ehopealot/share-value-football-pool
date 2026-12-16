import { poolType as poolTypeSchema, type PoolType } from "../contracts/commands";
import { authenticatePoolSecret } from "../security/pool-password";
import { PoolInitializationUnavailable, type PoolCommandClient } from "./pool-command-client";

export interface RegistryRecord {
  poolId: string;
  slug: string;
  creatorId: string;
  commandId: string;
  commandVersion: string;
  poolType: PoolType;
  status: "initializing" | "ready" | "failed";
  lastError?: string;
}

export type CreatePoolInput = {
  slug: string;
  creatorId: string;
  idempotencyKey: string;
  poolType?: PoolType;
  creatorName?: string;
  poolName?: string;
  password?: string;
};
type RegistryRow = { pool_id: string; normalized_slug: string; creator_id: string; command_id: string; pool_type: PoolType; status: RegistryRecord["status"]; last_error: string | null };
type ResponseRow = { normalized_slug: string; creator_id: string; initialization_fingerprint: string; response_json: string; created_at: string };
const INITIALIZATION_RETRY_GRACE_MS = 60_000;

const initializationFingerprint = (input: Required<CreatePoolInput>, normalizedSlug: string, authenticatorKey: string) =>
  // Omitted and explicit Share must produce the original keyed fingerprint.
  authenticatePoolSecret(JSON.stringify({ slug: normalizedSlug, creatorId: input.creatorId, creatorName: input.creatorName, poolName: input.poolName, password: input.password, ...(input.poolType === "survivor" ? { poolType: input.poolType } : {}) }), input.idempotencyKey, authenticatorKey);

const requireInitialization = (input: CreatePoolInput): Required<CreatePoolInput> => {
  if (!input.creatorName || !input.poolName || !input.password) throw new Error("INITIALIZATION_MATERIAL_REQUIRED");
  const format = poolTypeSchema.safeParse(input.poolType === undefined ? "share" : input.poolType);
  if (!format.success) throw new Error("INVALID_REQUEST");
  return { ...input, poolType: format.data, creatorName: input.creatorName, poolName: input.poolName, password: input.password };
};

export const normalizeSlug = (slug: string) => {
  const normalized = slug.trim().toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized)) throw new Error("Pool slug must be lowercase URL-safe words.");
  return normalized;
};
const toRecord = (row: RegistryRow): RegistryRecord => ({ poolId: row.pool_id, slug: row.normalized_slug, creatorId: row.creator_id, commandId: row.command_id, commandVersion: "0", poolType: row.pool_type, status: row.status, ...(row.last_error ? { lastError: row.last_error } : {}) });
const decodeResponse = (row: ResponseRow): RegistryRecord => {
  const record = JSON.parse(row.response_json) as Omit<RegistryRecord, "poolType"> & { poolType?: PoolType };
  return { ...record, poolType: record.poolType ?? "share" };
};

/**
 * D1 handles slug reservation and creation responses; PoolDO owns member
 * authorization, authoritative state, and each command's replay policy.
 */
export class PoolRegistry {
  constructor(private readonly db: D1Database, private readonly commands: PoolCommandClient, private readonly commandAuthenticatorKey?: string, private readonly survivorCreationEnabled = false) {}

  async create(input: CreatePoolInput): Promise<RegistryRecord> {
    const completeInput = requireInitialization(input);
    if (!this.commandAuthenticatorKey) throw new Error("COMMAND_AUTHENTICATOR_UNAVAILABLE");
    const slug = normalizeSlug(completeInput.slug);
    const fingerprint = initializationFingerprint(completeInput, slug, this.commandAuthenticatorKey);
    const replay = (row: ResponseRow) => {
      const record = decodeResponse(row);
      if (row.normalized_slug !== slug || row.creator_id !== completeInput.creatorId || row.initialization_fingerprint !== fingerprint || record.poolType !== completeInput.poolType) throw new Error("IDEMPOTENCY_CONFLICT");
      // Preserve the in-flight response. After an interrupted request the exact same
      // idempotent DO command can finish the reservation; no secrets are stored in D1.
      if (record.status === "initializing" && this.canInitialize(record.poolType) && Date.now() - Date.parse(row.created_at) >= INITIALIZATION_RETRY_GRACE_MS) return this.finish(record, completeInput);
      return record;
    };
    const existingResponse = await this.readResponse(completeInput.idempotencyKey);
    if (existingResponse) return replay(existingResponse);
    if (!this.canInitialize(completeInput.poolType)) throw new Error("POOL_FORMAT_DISABLED");
    const poolId = crypto.randomUUID();
    const reserved: RegistryRecord = { poolId, slug, creatorId: completeInput.creatorId, commandId: completeInput.idempotencyKey, commandVersion: "0", poolType: completeInput.poolType, status: "initializing" };
    const createdAt = new Date().toISOString();
    try {
      await this.db.batch([
        this.db.prepare("INSERT INTO pool_registry (pool_id, normalized_slug, do_name, creator_id, status, command_id, created_at, pool_type) VALUES (?, ?, ?, ?, 'initializing', ?, ?, ?)").bind(poolId, slug, poolId, completeInput.creatorId, completeInput.idempotencyKey, createdAt, completeInput.poolType),
        this.db.prepare("INSERT INTO pool_registry_command_response (command_id, normalized_slug, creator_id, initialization_fingerprint, response_json, command_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(completeInput.idempotencyKey, slug, completeInput.creatorId, fingerprint, JSON.stringify(reserved), "0", createdAt)
      ]);
    } catch {
      const racedResponse = await this.readResponse(completeInput.idempotencyKey);
      if (racedResponse) return replay(racedResponse);
      if (await this.getBySlug(slug)) throw new Error("Pool slug is already reserved.");
      throw new Error("POOL_UNAVAILABLE");
    }
    return this.finish(reserved, completeInput);
  }

  async getBySlug(slug: string): Promise<RegistryRecord | undefined> {
    const row = await this.db.prepare("SELECT pool_id, normalized_slug, creator_id, command_id, status, last_error, pool_type FROM pool_registry WHERE normalized_slug = ?").bind(normalizeSlug(slug)).first<RegistryRow>();
    return row ? toRecord(row) : undefined;
  }

  private canInitialize(poolType: PoolType): boolean { return poolType === "share" || this.survivorCreationEnabled; }

  private readResponse(commandId: string) {
    return this.db.prepare("SELECT normalized_slug, creator_id, initialization_fingerprint, response_json, created_at FROM pool_registry_command_response WHERE command_id = ?").bind(commandId).first<ResponseRow>();
  }

  private async finish(record: RegistryRecord, input: Required<CreatePoolInput>): Promise<RegistryRecord> {
    let final: RegistryRecord;
    try {
      const response = await this.commands.initializePool({ poolId: record.poolId, slug: record.slug, creatorId: record.creatorId, commandId: record.commandId, poolType: record.poolType, creatorName: input.creatorName, poolName: input.poolName, password: input.password });
      final = { ...record, commandVersion: response.commandVersion, status: "ready" };
    } catch (error) {
      // A transport failure may follow a commit. Leave the reservation recoverable.
      if (error instanceof PoolInitializationUnavailable) throw new Error("POOL_UNAVAILABLE");
      final = { ...record, status: "failed", lastError: error instanceof Error ? error.message : "Pool initialization failed." };
    }
    try {
      await this.db.batch([
        this.db.prepare("UPDATE pool_registry SET status = ?, last_error = ? WHERE pool_id = ? AND EXISTS (SELECT 1 FROM pool_registry_command_response WHERE command_id = ? AND json_extract(response_json, '$.status') = 'initializing')").bind(final.status, final.lastError ?? null, record.poolId, record.commandId),
        this.db.prepare("UPDATE pool_registry_command_response SET response_json = ?, command_version = ? WHERE command_id = ? AND json_extract(response_json, '$.status') = 'initializing'").bind(JSON.stringify(final), final.commandVersion, record.commandId)
      ]);
      const persisted = await this.readResponse(record.commandId);
      if (persisted) return decodeResponse(persisted);
    } catch { /* Both terminal writes commit together. An exact retry can reconcile an uncertain outcome. */ }
    throw new Error("POOL_UNAVAILABLE");
  }
}
