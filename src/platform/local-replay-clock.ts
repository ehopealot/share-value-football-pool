import type { D1Database } from "@cloudflare/workers-types";
import type { Clock } from "./clock";

export const NFL_REPLAY_START = "2026-09-09T18:59:00.000Z";
export const NFL_REPLAY_CLOCK_KEY = "local-nfl-replay-clock";

export async function replayClock(db: D1Database): Promise<Clock> {
  const value = await db.prepare("SELECT cursor FROM odds_ingestion WHERE provider = ?").bind(NFL_REPLAY_CLOCK_KEY).first<string>("cursor");
  const instant = Date.parse(value ?? NFL_REPLAY_START);
  return { now: () => new Date(instant) };
}

/** Witnesses a fresh database on first advance; a seeded poll would floor ingestion at wall time. */
export async function advanceReplayClock(db: D1Database, currentTime: string): Promise<boolean> {
  if (currentTime < NFL_REPLAY_START) return false;
  const result = await db.prepare(`INSERT INTO odds_ingestion (provider, cursor)
    SELECT ?, ? WHERE EXISTS (SELECT 1 FROM odds_ingestion WHERE provider = ?)
      OR (NOT EXISTS (SELECT 1 FROM odds_ingestion) AND NOT EXISTS (SELECT 1 FROM sports_event))
    ON CONFLICT(provider) DO UPDATE SET cursor=excluded.cursor WHERE excluded.cursor >= odds_ingestion.cursor`)
    .bind(NFL_REPLAY_CLOCK_KEY, currentTime, NFL_REPLAY_CLOCK_KEY).run();
  return result.meta.changes === 1;
}
