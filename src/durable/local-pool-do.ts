import { AsyncLocalStorage } from "node:async_hooks";
import { PoolDO as ProductionPoolDO } from "./pool-do";
import { replayClock } from "../platform/local-replay-clock";
import type { Clock } from "../platform/clock";
import { ProjectionConsumer } from "../services/projections";
import type { OutboxSender } from "./outbox";
import { nflReplayPrefix } from "../worker/nfl-season-replay-contract";

type Row = Record<string, SqlStorageValue>;
const first = (sql: SqlStorage, query: string, ...params: SqlStorageValue[]): Row | undefined => [...sql.exec<Row>(query, ...params)][0];
const replayAlarmKey = "nfl-replay-alarm";

/** Local-only DO identity: fixture requests are handled here; every command delegates unchanged. */
export class PoolDO extends ProductionPoolDO {
  private readonly replay: boolean;
  private readonly requestClock = new AsyncLocalStorage<Clock>();

  constructor(state: DurableObjectState, env: ConstructorParameters<typeof ProductionPoolDO>[1] & { NFL_SEASON_REPLAY?: string }) {
    // Local fixture alarms must never send operational mail, even with operator-local secrets present.
    super(state, { ...env, RESEND_API_KEY: undefined });
    this.replay = env.NFL_SEASON_REPLAY === "1";
    if (this.replay && !env.DB) throw new Error("NFL replay requires D1");
    // The ordinary fixture read clock does not participate in NFL replay or production.
    if (!this.replay) state.storage.sql.exec("CREATE TABLE IF NOT EXISTS local_read_time (id INTEGER PRIMARY KEY CHECK (id = 1), read_time TEXT NOT NULL)");
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (this.replay) {
      if (url.pathname === `${nflReplayPrefix}/alarm`) return this.replayAlarm(request, url);
      if (url.pathname.startsWith("/__local-test/") || url.pathname === "/internal/settle") return new Response("Not found", { status: 404 });
      const clock = await replayClock(this.env.DB!);
      return this.requestClock.run(clock, () => super.fetch(request));
    }
    if (url.pathname === "/__local-test/current-time") {
      if (request.method !== "POST") return new Response("Not found", { status: 404 });
      const body = await request.json().catch(() => null) as { currentTime?: unknown } | null;
      const currentTime = body?.currentTime;
      if (currentTime === null) {
        this.state.storage.sql.exec("DELETE FROM local_read_time");
        return Response.json({ ok: true, currentTime: null });
      }
      const at = typeof currentTime === "string" ? new Date(currentTime).getTime() : Number.NaN;
      if (!Number.isFinite(at)) return Response.json({ code: "INVALID_LOCAL_CONTROL" }, { status: 400 });
      this.state.storage.sql.exec("INSERT OR REPLACE INTO local_read_time (id, read_time) VALUES (1, ?)", currentTime);
      return Response.json({ ok: true, currentTime });
    }
    if (url.pathname === "/__local-test/alarm") {
      const at = new Date(url.searchParams.get("currentTime") ?? "").getTime();
      if (request.method !== "POST" || !Number.isFinite(at)) return new Response("Not found", { status: 404 });
      await this.alarm(at);
      const messages = [...this.state.storage.sql.exec<Row>("SELECT id, event_type, version, payload_json FROM outbox WHERE delivered_at IS NOT NULL")].map((row) => ({
        eventId: String(row.id), eventType: String(row.event_type), version: String(row.version), payload: JSON.parse(String(row.payload_json))
      }));
      return Response.json({ ok: true, messages });
    }
    if (url.pathname === "/__local-test/close-season") {
      if (request.method !== "POST") return new Response("Not found", { status: 404 });
      const sql = this.state.storage.sql;
      const season = first(sql, "SELECT id FROM season WHERE state = 'active'");
      const pool = first(sql, "SELECT commissioner_id FROM pool LIMIT 1");
      if (!season || !pool) return new Response("Not found", { status: 404 });
      await this.state.storage.transaction(async () => this.execute({ type: "CloseSeason", commandId: crypto.randomUUID(), actorId: String(pool.commissioner_id), seasonId: String(season.id), reason: "Local lifecycle test transition" }));
      return Response.json({ closed: true });
    }
    return super.fetch(request);
  }

  protected override survivorScheduleSource() { return this.replay ? "replay" as const : "reviewed" as const; }

  protected override survivorCreationEnabled(): boolean { return this.replay; }

  protected override contestTime(): Date {
    if (!this.replay) return super.contestTime();
    const clock = this.requestClock.getStore();
    if (!clock) throw new Error("NFL replay contest clock not initialized");
    return clock.now();
  }

  /** The ordinary stored fixture clock only affects human reads, not wager validation. */
  protected override authoritativeTime(): Date {
    const stored = this.replay ? undefined : first(this.state.storage.sql, "SELECT read_time FROM local_read_time WHERE id = 1");
    return stored === undefined ? super.authoritativeTime() : new Date(String(stored.read_time));
  }

  protected override async scheduleAlarm(deadline: number): Promise<void> {
    if (this.replay) this.state.storage.kv.put(replayAlarmKey, deadline);
    else await super.scheduleAlarm(deadline);
  }

  protected override async scheduledAlarm(): Promise<number | null> {
    return this.replay ? this.state.storage.kv.get<number>(replayAlarmKey) ?? null : super.scheduledAlarm();
  }

  // Replay dispatches explicitly; even a stale wall-clock callback must not run work.
  protected override async alarm(currentTime?: number | AlarmInvocationInfo): Promise<void> {
    if (!this.replay) await super.alarm(currentTime);
  }

  protected override outboxQueue(): OutboxSender | undefined {
    if (!this.replay) return super.outboxQueue();
    // Inline the real consumer in replay rather than waiting for Wrangler's wall-clock queue delivery.
    const consumer = new ProjectionConsumer(this.env.DB!, async () => this.projectionSnapshot(this.state.storage.sql));
    return { send: message => consumer.consume(message) };
  }

  private async replayAlarm(request: Request, url: URL): Promise<Response> {
    if (request.method === "GET") {
      const deadline = await this.scheduledAlarm();
      return Response.json({ deadline: deadline === null ? null : new Date(deadline).toISOString() });
    }
    if (request.method !== "POST") return new Response("Not found", { status: 404 });
    const clock = await replayClock(this.env.DB!);
    const now = clock.now();
    const pending = this.state.storage.kv.get<number>(replayAlarmKey);
    // Check and consume the actual registration without yielding between them.
    if (url.searchParams.get("currentTime") !== now.toISOString() || pending === undefined || pending > now.getTime()
      || url.searchParams.get("deadline") !== new Date(pending).toISOString()) return Response.json({ code: "REPLAY_ALARM_NOT_DUE" }, { status: 409 });
    this.state.storage.kv.delete(replayAlarmKey);
    await this.requestClock.run(clock, () => super.alarm());
    return Response.json({ ran: true });
  }
}
