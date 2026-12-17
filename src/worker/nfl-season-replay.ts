import type { Context, Hono } from "hono";
import { z } from "zod";
import { replaySeasonYear, rolloverSeasonYear, rolloverWeeks, weeks } from "../../e2e/fixtures/nfl-season/schedule";
import { providerEventSnapshot } from "../contracts/provider";
import type { ProviderEvent } from "../odds/types";
import { importReplayNflSchedule, readPublishedNflWeek } from "../odds/nfl-schedule";
import { advanceReplayClock, replayClock } from "../platform/local-replay-clock";
import { runOddsCron } from "./cron";

import { nflReplayPrefix as prefix, type ReplayAlarm, type ReplayEvidence } from "./nfl-season-replay-contract";
const timestamp = z.string().datetime().refine(value => Number.isFinite(Date.parse(value))).transform(value => new Date(value).toISOString());
const timeRequest = z.object({ currentTime: timestamp }).strict();
const feedRequest = z.object({ asOf: timestamp, events: z.array(providerEventSnapshot).max(weeks.reduce((total, week) => total + week.games.length, 0)) }).strict();
const alarmRow = z.object({ poolSlug: z.string().min(1).max(64), deadline: timestamp }).strict();
const drainRequest = z.object({ required: alarmRow.optional() }).strict();
const maxAlarmInvocations = 32;
const fixtureSeasonYear = z.union([z.literal(replaySeasonYear), z.literal(rolloverSeasonYear)]);
const replayScheduleRequest = z.object({
  seasonYear: fixtureSeasonYear.default(replaySeasonYear), throughWeek: z.number().int().min(0).max(weeks.length).default(0)
}).strict().refine(({ seasonYear, throughWeek }) => seasonYear === replaySeasonYear || throughWeek === 0);

function fixtureCalendar({ seasonYear, throughWeek }: z.infer<typeof replayScheduleRequest>) {
  const calendar = seasonYear === replaySeasonYear ? weeks : rolloverWeeks;
  return {
    seasonYear, phase: "regular", revision: throughWeek + 1,
    review: { reference: "Synthetic NFL replay calendar", reviewer: "NFL replay fixture", reason: throughWeek ? `Reviewed provider links through Week ${throughWeek}` : "Initial calendar independent of provider snapshots" },
    weeks: calendar.map(week => ({ week: week.number, gameIds: week.games.map(game => game.id) })),
    games: calendar.flatMap(week => week.games.map(game => ({ id: game.id, week: week.number, home: game.home, away: game.away,
      kickoff: game.kickoff, status: "scheduled", providerEventId: week.number <= throughWeek ? game.id : null })))
  };
}

function snapshotError(events: ProviderEvent[], asOf: string): string | undefined {
  const expected = new Map(weeks.filter(week => week.publishAt <= asOf).flatMap(week => week.games.map(game => [game.id, game] as const)));
  for (const event of events) {
    const game = expected.get(event.id);
    if (!game) return `Unexpected, duplicated, or not yet published event ${event.id}`;
    if (event.sport !== "nfl" || event.postseason || event.homeTeam !== game.home || event.awayTeam !== game.away) return `Incorrect identity for ${event.id}`;
    const startsAt = Date.parse(event.commenceTime);
    if (event.status === "final") {
      if (startsAt > Date.parse(asOf) || event.homeScore === undefined || event.awayScore === undefined) return `Premature or incomplete final for ${event.id}`;
    } else if (event.homeScore !== undefined || event.awayScore !== undefined || (event.status === "in_progress" && startsAt > Date.parse(asOf))) {
      return `Premature score or status for ${event.id}`;
    }
    expected.delete(event.id);
  }
  if (expected.size) return `Missing published events: ${[...expected.keys()].join(", ")}`;
}

const readyPools = async (db: D1Database, pools: DurableObjectNamespace) => {
  const rows = await db.prepare("SELECT normalized_slug, pool_id FROM pool_registry WHERE status = 'ready' ORDER BY normalized_slug").all<{ normalized_slug: string; pool_id: string }>();
  return new Map(rows.results.map(row => [row.normalized_slug, pools.get(pools.idFromName(row.pool_id))]));
};
const readAlarm = async (poolSlug: string, pool: DurableObjectStub): Promise<ReplayAlarm | null> => {
  const response = await pool.fetch(`https://pool.internal${prefix}/alarm`);
  if (!response.ok) throw new Error(`Cannot inspect replay alarm for ${poolSlug}: ${response.status}`);
  const { deadline } = await response.json<{ deadline: string | null }>();
  return deadline === null ? null : { poolSlug, deadline };
};
const sortAlarms = (alarms: ReplayAlarm[]) => alarms.sort((a, b) => a.deadline.localeCompare(b.deadline) || a.poolSlug.localeCompare(b.poolSlug));
const pendingAlarms = async (pools: Awaited<ReturnType<typeof readyPools>>) => sortAlarms(
  (await Promise.all([...pools].map(([slug, pool]) => readAlarm(slug, pool)))).filter((alarm): alarm is ReplayAlarm => alarm !== null)
);
const body = (c: Context) => c.req.json().catch(() => null);

/** Installed in replay instead of the legacy mutation and unconditional alarm controls. */
export function installNflSeasonReplayControls(app: Hono, db: D1Database, pools: DurableObjectNamespace): void {
  app.post(`${prefix}/time`, async c => {
    const input = timeRequest.safeParse(await body(c));
    if (!input.success) return c.json({ code: "INVALID_LOCAL_CONTROL" }, 400);
    const { currentTime } = input.data;
    if (!await advanceReplayClock(db, currentTime)) return c.json({ code: "NFL_REPLAY_CLOCK_REGRESSION_OR_NONEMPTY_DATABASE" }, 409);
    return c.json({ currentTime });
  });
  app.post(`${prefix}/schedule`, async c => {
    const input = replayScheduleRequest.safeParse(await body(c));
    if (!input.success) return c.json({ code: "INVALID_LOCAL_CONTROL" }, 400);
    // The caller can request a revision, but cannot supply a calendar, timestamps, or results.
    try {
      return c.json(await importReplayNflSchedule(db, fixtureCalendar(input.data)));
    } catch (error) {
      return c.json({ code: "NFL_REPLAY_SCHEDULE_NOT_PUBLISHED", detail: String(error) }, 409);
    }
  });
  app.get(`${prefix}/schedule/:week`, async c => {
    const week = c.req.param("week");
    const seasonYear = fixtureSeasonYear.safeParse(Number(c.req.query("seasonYear") ?? replaySeasonYear));
    if (!/^(?:[1-9]|1[0-8])$/.test(week) || !seasonYear.success) return c.json({ code: "INVALID_LOCAL_CONTROL" }, 400);
    const slate = await readPublishedNflWeek(db, { seasonYear: seasonYear.data, week: Number(week), now: (await replayClock(db)).now(), source: "replay" });
    return slate ? c.json(slate) : c.json({ code: "NFL_REPLAY_SCHEDULE_NOT_PUBLISHED" }, 404);
  });
  app.post(`${prefix}/feed`, async c => {
    const input = feedRequest.safeParse(await body(c));
    if (!input.success) return c.json({ code: "INVALID_LOCAL_CONTROL", detail: input.error.issues }, 400);
    const clock = await replayClock(db);
    const currentTime = clock.now().toISOString();
    if (input.data.asOf !== currentTime) return c.json({ code: "NFL_REPLAY_FEED_CLOCK_MISMATCH", currentTime, asOf: input.data.asOf }, 409);
    const invalid = snapshotError(input.data.events, currentTime);
    if (invalid) return c.json({ code: "NFL_REPLAY_INVALID_SNAPSHOT", detail: invalid }, 400);
    if (!await advanceReplayClock(db, currentTime)) return c.json({ code: "NFL_REPLAY_CLOCK_REGRESSION_OR_NONEMPTY_DATABASE" }, 409);
    return c.json(await runOddsCron(db, { async events(league) { return { events: league === "nfl" ? input.data.events : [] }; } }, clock));
  });
  app.get(`${prefix}/evidence`, async c => {
    type StoredEvent = Omit<ReplayEvidence["events"][number], "homeScore" | "awayScore"> & { homeScore: string | null; awayScore: string | null };
    type StoredOffer = Omit<ReplayEvidence["offers"][number], "policyVersion" | "outcomes"> & { payload: string };
    const [events, offers, feed] = await db.batch([
      db.prepare("SELECT provider_event_id AS eventId, starts_at AS startsAt, home_team AS homeTeam, away_team AS awayTeam, status, home_score AS homeScore, away_score AS awayScore, correction_version AS correctionVersion, finalized_at AS finalizedAt, omitted_at AS omittedAt FROM sports_event ORDER BY provider_event_id"),
      db.prepare("SELECT event_id AS eventId, market, canonical_book AS canonicalBook, retrieved_at AS retrievedAt, offer_version AS offerVersion, payload_json AS payload FROM market_offer ORDER BY event_id, market"),
      db.prepare("SELECT last_success_at AS lastSuccessAt FROM odds_ingestion WHERE provider = 'odds'")
    ]);
    return c.json({
      currentTime: (await replayClock(db)).now().toISOString(),
      lastSuccessAt: (feed.results[0] as { lastSuccessAt: string } | undefined)?.lastSuccessAt ?? null,
      events: (events.results as StoredEvent[]).map(row => ({ ...row, homeScore: row.homeScore === null ? null : Number(row.homeScore), awayScore: row.awayScore === null ? null : Number(row.awayScore) })),
      offers: (offers.results as StoredOffer[]).map(({ payload, ...row }) => ({ ...row, ...(JSON.parse(payload) as Pick<ReplayEvidence["offers"][number], "outcomes" | "policyVersion">) }))
    } satisfies ReplayEvidence);
  });
  app.get(`${prefix}/alarms`, async c => c.json({
    currentTime: (await replayClock(db)).now().toISOString(), pending: await pendingAlarms(await readyPools(db, pools))
  }));
  app.post(`${prefix}/alarms`, async c => {
    const input = drainRequest.safeParse(await body(c));
    if (!input.success) return c.json({ code: "INVALID_LOCAL_CONTROL" }, 400);
    const currentTime = (await replayClock(db)).now().toISOString();
    const activePools = await readyPools(db, pools);
    const pending = await pendingAlarms(activePools);
    const { required } = input.data;
    const ran: ReplayAlarm[] = [];
    if (required) {
      if (!pending.some(alarm => alarm.poolSlug === required.poolSlug && alarm.deadline === required.deadline)) {
        return c.json({ code: "NFL_REPLAY_REQUIRED_ALARM_MISSING", required, pending }, 409);
      }
      if (required.deadline > currentTime) return c.json({ code: "NFL_REPLAY_REQUIRED_ALARM_NOT_DUE", required, currentTime }, 409);
    }
    while (pending.length && pending[0].deadline <= currentTime) {
      if (ran.length >= maxAlarmInvocations) return c.json({ code: "NFL_REPLAY_DRAIN_LIMIT", currentTime, ran, pending }, 409);
      const alarm = pending.shift()!;
      const pool = activePools.get(alarm.poolSlug)!;
      const response = await pool.fetch(`https://pool.internal${prefix}/alarm?deadline=${encodeURIComponent(alarm.deadline)}&currentTime=${encodeURIComponent(currentTime)}`, { method: "POST" });
      if (!response.ok) return c.json({ code: "NFL_REPLAY_ALARM_NOT_RUN", alarm, detail: await response.text() }, 409);
      ran.push(alarm);
      const next = await readAlarm(alarm.poolSlug, pool);
      if (next) { pending.push(next); sortAlarms(pending); }
    }
    return c.json({ currentTime, ran, pending });
  });
}
