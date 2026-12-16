import { deepStrictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { APIResponse, Page } from "@playwright/test";
import { expect, nflSeasonTest } from "./fixtures/local-worker";
import { NflSeasonReplay } from "./fixtures/nfl-season/replay";
import { results } from "./fixtures/nfl-season/results";
import { weeks } from "./fixtures/nfl-season/schedule";
import type { ReplayEvidence } from "../src/worker/nfl-season-replay-contract";

const poolSlug = "nfl-replay-smoke";
const gameResults = new Map(results.map(result => [result.gameId, result]));
const gameIds = (games: ReadonlyArray<{ id: string }>) => games.map(game => game.id).sort();
const shift = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();

type WeekReport = {
  week: number;
  comparison: "incomplete" | "passed";
  steps: Array<{ at: string; visibleGames: number; finals: number; weekFinals: number; canonicalDigest: string }>;
  scheduleDigest?: string;
  finalEvidence?: { events: ReplayEvidence["events"]; offers: ReplayEvidence["offers"] };
};
type ReplayReport = { scope: string; outboxDeadline?: string; weeks: WeekReport[] };

async function readJson<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return await response.json() as T;
}

async function signInAndCreatePool(page: Page, origin: string) {
  const request = page.context().request;
  const post = (path: string, data: object) => request.post(`${origin}${path}`, { data, headers: { origin } });
  const credentials = { email: "commissioner@nfl-replay.test", password: "nfl-replay-test-password" };
  await readJson(await post("/api/auth/sign-up/email", { ...credentials, name: "Replay commissioner" }));
  await readJson(await post("/api/auth/sign-in/email", credentials));
  await readJson(await post("/api/pools", { slug: poolSlug, poolName: "NFL replay smoke", password: "test-pool-password", idempotencyKey: "nfl-replay-smoke-create" }), 201);
}

function checkCanonical(evidence: ReplayEvidence, week: number, asOf: string) {
  const games = weeks.slice(0, week).flatMap(row => row.games);
  const { events, offers } = evidence;
  const when = `NFL week ${week} ${asOf}`;
  deepStrictEqual(evidence.currentTime, asOf, when);
  deepStrictEqual(evidence.lastSuccessAt, asOf, when);
  deepStrictEqual(events.map(event => event.eventId).sort(), gameIds(games), `${when} canonical games`);
  deepStrictEqual(offers.map(offer => offer.eventId).sort(), gameIds(games), `${when} canonical spreads`);
  const byEvent = new Map(events.map(event => [event.eventId, event]));
  const byOffer = new Map(offers.map(offer => [offer.eventId, offer]));
  for (const game of games) {
    const final = gameResults.get(game.id)!;
    const isFinal = final.at <= asOf;
    const expectedEvent = {
      eventId: game.id, homeTeam: game.home, awayTeam: game.away, startsAt: game.kickoff,
      status: isFinal ? "final" : game.kickoff <= asOf ? "in_progress" : "scheduled", omittedAt: null,
      correctionVersion: isFinal ? "1" : "0", finalizedAt: isFinal ? final.at : null,
      homeScore: isFinal ? final.homeScore : null, awayScore: isFinal ? final.awayScore : null
    };
    const expectedOffer = {
      eventId: game.id, market: "spread", canonicalBook: "DraftKings", policyVersion: "CANONICAL_BOOKS_2026_V1", retrievedAt: asOf,
      offerVersion: `${game.id}:spread:${asOf}`, outcomes: [
        { name: game.home, price: -110, point: game.homeLine }, { name: game.away, price: -110, point: -game.homeLine }
      ]
    };
    const assertGameEvidence = (actual: unknown, expected: unknown, section: string) => deepStrictEqual(actual, expected, `${when} ${section} ${game.id}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`);
    assertGameEvidence(byEvent.get(game.id), expectedEvent, "event");
    assertGameEvidence(byOffer.get(game.id), expectedOffer, "spread");
  }
}

const test = nflSeasonTest.extend<{ reports: ReplayReport[] }>({
  reports: async ({}, use, testInfo) => {
    const reports: ReplayReport[] = [];
    try { await use(reports); } finally {
      for (const [i, report] of reports.entries()) {
        await writeFile(testInfo.outputPath(`nfl-replay-run-${i + 1}-weeks.json`), JSON.stringify(report, null, 2));
      }
    }
  }
});
test.use({ trace: "retain-on-failure" });
test("NFL season replay harness smoke: 18 weeks of canonical inputs and controlled time", async ({ browser, reports, runNflSeasonWorker }) => {
  test.setTimeout(360_000);
  for (const run of [1, 2]) {
    const report: ReplayReport = { scope: "Phase 0 canonical feed, odds UI and registered outbox alarm; Phase 1B published calendar; no NFL pool format exercised", weeks: [] };
    reports.push(report);
    await test.step(`Fresh replay ${run}`, async () => {
      await runNflSeasonWorker(async ({ baseURL }) => {
        const replay = new NflSeasonReplay(baseURL);
        const context = await browser.newContext({ timezoneId: "America/Los_Angeles" });
        try {
          const page = await context.newPage();
          const matchups = (away: string, home: string) => page.getByRole("link", { name: `Matchup details for ${away} at ${home}`, exact: true });
          const board = `${baseURL}/p/${poolSlug}/odds`;
          const start = weeks[0].publishAt;
          expect(await replay.evidence()).toMatchObject({ events: [], offers: [], lastSuccessAt: null });
          await replay.advance(start);
          expect(await replay.publishSchedule()).toEqual({ published: true });
          for (const week of weeks) {
            const slate = await replay.schedule(week.number);
            expect(gameIds(slate.games), `advance calendar Week ${week.number}`).toEqual(gameIds(week.games));
            expect(slate.games.every(game => game.status === "scheduled" && game.provider.state === "unmapped")).toBe(true);
          }
          expect(await replay.evidence()).toMatchObject({ events: [], offers: [], lastSuccessAt: null });
          await signInAndCreatePool(page, baseURL);
          const deadline = shift(start, 1_000); // the application's post-command drain grace
          const alarm = { poolSlug, deadline };
          report.outboxDeadline = deadline;
          expect(await replay.alarms()).toEqual({ currentTime: start, pending: [alarm] });
          expect((await replay.drain()).ran).toEqual([]);

          for (const week of weeks) await test.step(`Fresh run ${run}, NFL week ${week.number}`, async () => {
            const weekReport: WeekReport = { week: week.number, comparison: "incomplete", steps: [] };
            report.weeks.push(weekReport);
            const opener = week.games[1];
            const weekIds = new Set(gameIds(week.games));
            const finals = results.filter(result => weekIds.has(result.gameId));
            const snapshots = [...new Set([week.publishAt, ...week.games.map(game => game.kickoff), ...finals.map(result => result.at)])].sort();
            for (const asOf of snapshots) await test.step(asOf, async () => {
              if (week.number === 1 && asOf === opener.kickoff) {
                // No provider poll changes the board at this boundary: its real read must respect the clock.
                const justBefore = shift(asOf, -1);
                await replay.advance(justBefore);
                await page.clock.setFixedTime(new Date(justBefore));
                await page.goto(board);
                await expect(matchups(opener.away, opener.home)).toBeVisible();
                await replay.advance(asOf);
                await page.clock.setFixedTime(new Date(asOf));
                await page.reload();
                await expect(matchups(week.games[0].away, week.games[0].home)).toBeVisible();
                await expect(matchups(opener.away, opener.home)).toHaveCount(0);
                expect(await page.evaluate(() => new Date().toISOString())).toBe(asOf);
              } else {
                await replay.advance(asOf);
              }
              const published = await replay.publish(asOf);
              const evidence = await replay.evidence();
              const weekEvents = evidence.events.filter(event => weekIds.has(event.eventId));
              weekReport.steps.push({ at: asOf, visibleGames: evidence.events.length, finals: evidence.events.filter(event => event.status === "final").length,
                weekFinals: weekEvents.filter(event => event.status === "final").length, canonicalDigest: createHash("sha256").update(JSON.stringify(evidence)).digest("hex") });
              expect(published).toMatchObject({ events: evidence.events.length, offers: evidence.offers.length });
              if (asOf === snapshots.at(-1)) weekReport.finalEvidence = { events: weekEvents, offers: evidence.offers.filter(offer => weekIds.has(offer.eventId)) };
              checkCanonical(evidence, week.number, asOf);
              if (week.number === 1 && asOf === start) {
                await replay.advance(deadline);
                expect(await replay.drain(alarm)).toEqual({ currentTime: deadline, ran: [alarm], pending: [] });
                expect((await replay.drain()).ran).toEqual([]); // no duplicate dispatch without registration
                const memberships = await readJson<{ memberships: Array<{ slug: string; role: string }> }>(await context.request.get(`${baseURL}/api/pools`));
                expect(memberships.memberships.map(({ slug, role }) => ({ slug, role }))).toEqual([{ slug: poolSlug, role: "commissioner" }]);
              }
              if (asOf === week.publishAt) {
                expect(await replay.publishSchedule(week.number)).toEqual({ published: true });
                const slate = await replay.schedule(week.number);
                expect(slate).toMatchObject({ seasonYear: 2026, week: week.number, revision: week.number + 1 });
                expect(gameIds(slate.games), `mapped calendar Week ${week.number}`).toEqual(gameIds(week.games));
                for (const game of week.games) expect(slate.games.find(({ id }) => id === game.id)).toMatchObject({
                  home: game.home, away: game.away, kickoff: game.kickoff, lockAt: game.kickoff, status: "scheduled", providerEventId: game.id,
                  provider: { state: "observed", status: "scheduled", correctionVersion: "0" }
                });
                weekReport.scheduleDigest = createHash("sha256").update(JSON.stringify(slate)).digest("hex");
                const response = await readJson<{ offers: Array<{ eventId: string }>; feed: { status: string; lastSuccessAt: string } }>(await context.request.get(`${baseURL}/api/p/${poolSlug}/odds`));
                expect(response.offers.map(offer => offer.eventId).sort(), `NFL week ${week.number} app odds board`).toEqual(gameIds(week.games));
                expect(response.feed).toMatchObject({ status: "current", lastSuccessAt: asOf });
              }
              if (week.number === 18 && asOf === gameResults.get(opener.id)!.at) {
                expect(weekEvents.find(event => event.eventId === opener.id)).toMatchObject({ status: "final", homeScore: 17, awayScore: 21 });
                expect(weekEvents.find(event => event.eventId === week.games[0].id)).toMatchObject({ status: "scheduled", homeScore: null, awayScore: null });
              }
            });
            const scores = await readJson<Array<{ eventId: string; home: string; away: string }>>(await context.request.get(`${baseURL}/api/p/${poolSlug}/scores`));
            expect(scores.filter(score => weekIds.has(score.eventId)).sort((a, b) => a.eventId.localeCompare(b.eventId)), `NFL week ${week.number} app scores`).toEqual(
              finals.map(result => ({ eventId: result.gameId, home: String(result.homeScore), away: String(result.awayScore) })).sort((a, b) => a.eventId.localeCompare(b.eventId))
            );
            weekReport.comparison = "passed";
          });
          expect(report.weeks).toHaveLength(18);
          expect(report.weeks.at(-1)?.steps.at(-1)).toMatchObject({ visibleGames: 272, finals: 272 });
        } finally { await context.close(); }
      });
    });
  }
  expect(reports[1], "canonical and deadline evidence must reproduce on fresh storage").toEqual(reports[0]);
});
