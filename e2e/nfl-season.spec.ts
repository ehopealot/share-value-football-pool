import { deepStrictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { APIResponse, Page } from "@playwright/test";
import { expect, nflSeasonTest } from "./fixtures/local-worker";
import { NflSeasonReplay } from "./fixtures/nfl-season/replay";
import { results } from "./fixtures/nfl-season/results";
import { rolloverSeasonYear, rolloverWeeks, weeks, type Week } from "./fixtures/nfl-season/schedule";
import type { ReplayEvidence } from "../src/worker/nfl-season-replay-contract";
import { cards } from "./fixtures/nfl-season/actions";
import { playerVariants, replayVariants } from "./fixtures/nfl-season/variations";
import { createPool, fixtureTeamName, members, responseJson, shiftTime, signUpAndLogIn, SurvivorBrowserReplay, survivorSlug, type SurvivorWeekReport } from "./fixtures/nfl-season/survivor-browser";
import { ReadMyWagers, ReadPoolView } from "../src/contracts/http";
import { displayTeamName } from "../src/web/team-display";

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
type SurvivorReport = { scope: string; weeks: SurvivorWeekReport[]; rollover?: { year: number; week: SurvivorWeekReport } };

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

const test = nflSeasonTest.extend<{ reports: ReplayReport[]; survivorReports: SurvivorReport[] }>({
  reports: async ({}, use, testInfo) => {
    const reports: ReplayReport[] = [];
    try { await use(reports); } finally {
      for (const [i, report] of reports.entries()) {
        await writeFile(testInfo.outputPath(`nfl-replay-run-${i + 1}-weeks.json`), JSON.stringify(report, null, 2));
      }
    }
  },
  survivorReports: async ({}, use, testInfo) => {
    const reports: SurvivorReport[] = [];
    try { await use(reports); } finally {
      for (const [i, report] of reports.entries()) {
        await writeFile(testInfo.outputPath(`nfl-survivor-run-${i + 1}-weeks.json`), JSON.stringify(report, null, 2));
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

const finalAt = (id: string) => gameResults.get(id)!.at;
const settleAt = (week: Week) => week.games.map(game => finalAt(game.id)).sort().at(-1)!;
const addWeek = (report: SurvivorReport, week: number) => {
  const row: SurvivorWeekReport = { week, comparison: "incomplete", alarms: [], evidence: {} };
  report.weeks.push(row);
  return row;
};

async function playSurvivorWeek(driver: SurvivorBrowserReplay, week: Week, report: SurvivorWeekReport, mode: "baseline" | "wipeout" | "tie" = "baseline") {
  const number = week.number;
  const [a, b] = week.games;
  const observations = mode === "wipeout" ? replayVariants.wipeout : mode === "tie" ? replayVariants.survivorTie : undefined;
  if (number > 1) await driver.publishWeek(number, observations);
  const repeat = number === 2 ? playerVariants.repeatTeam : undefined;
  if (repeat) await driver.savePick("Ada", number, repeat.gameId, repeat.team, "SURVIVOR_TEAM_ALREADY_USED");
  const [ada] = cards(week, "survivor", "Ada");
  await driver.saveAdaThroughUi(number, ada.gameId, ada.team, repeat?.team);
  for (const name of members.slice(1)) {
    for (const { gameId, team } of cards(week, "survivor", name)) await driver.savePick(name, number, gameId, team);
  }

  // Public data must be empty even for the owner/commissioner. The viewer slot is separate and strictly owner-only.
  await driver.beforeKickoff(b.kickoff, report);
  const privateViews = await Promise.all(members.map(member => driver.week(number, member)));
  report.evidence.beforeFirstKickoff = { at: privateViews[0].asOf, revealedCounts: Object.fromEntries(privateViews.map((view, index) => [members[index], view.slate.picks.length])) };
  for (const [index, view] of privateViews.entries()) {
    const member = members[index];
    expect(view.slate.picks, `Week ${number} before kickoff for ${member}`).toEqual([]);
    expect(view.slate.withoutPick).toEqual([]);
    const [saved] = cards(week, "survivor", member);
    if (saved) expect(view.viewer.pick).toMatchObject({ memberId: driver.id(member), gameId: saved.gameId, teamId: saved.team, revision: 1, grade: null });
    else expect(view.viewer.pick).toBeNull();
  }
  if (number === 1) {
    const ben = driver.page("Ben");
    await ben.goto(`${driver.pool}/picks`);
    for (const page of [driver.page(), ben]) await expect(page.getByText("No picks have been revealed for this week.")).toBeVisible();
    const audit = await driver.audit();
    expect(audit.slates.flatMap(slate => slate.picks)).toEqual([]);
    expect(audit.gradeHistory).toEqual([]);
  }

  await driver.advance(b.kickoff);
  if (number === 1) {
    // Without dispatching an alarm the command clock is already at the exact cutoff.
    await driver.savePick("Dee", number, a.id, a.home, "SURVIVOR_PICK_LOCKED"); // old game locked
    await driver.savePick("Ben", number, b.id, b.away, "SURVIVOR_PICK_LOCKED"); // new game locked
    const waiting = await driver.week(number);
    expect(waiting.slate.picks).toEqual([]);
    expect(waiting.slate.withoutPick).toEqual([]);
  }
  await driver.drainRegistered(report, b.kickoff);
  if (number === 1 || number === 18) {
    const revealed = number === 1 ? "Dee" : "Ben";
    const first = await driver.week(number);
    report.evidence.firstKickoff = { at: first.asOf, revealed, rosterFrozenAt: first.rosterFrozenAt };
    expect(first.rosterFrozenAt).toBe(weeks[0].games[1].kickoff);
    expect(first.slate.picks).toEqual([expect.objectContaining({ memberId: driver.id(revealed), gameId: b.id, teamId: b.home, grade: null })]);
    expect(first.slate.withoutPick).toEqual([]);
    if (number === 1) {
      for (const page of [driver.page(), driver.page("Ben")]) {
        await page.getByRole("button", { name: "Refresh weekly picks" }).click();
        const revealedPicks = page.getByRole("region", { name: "Revealed picks" });
        await expect(revealedPicks.getByRole("rowheader")).toHaveText(["Dee"]);
        await expect(revealedPicks.getByRole("cell", { name: fixtureTeamName(b.home) })).toBeVisible();
      }
    }
    await driver.finalizeAt(finalAt(b.id), report, observations);
    const partial = await driver.week(number);
    expect(partial.slate.picks).toEqual([expect.objectContaining({ memberId: driver.id(revealed), grade: mode === "tie" ? "tie" : "loss" })]);
    expect(partial.slate.withoutPick).toEqual([]);
    expect(partial.slate.settledAt).toBeNull();
    expect(partial.standings.map(row => row.status)).not.toContain("winner");
    expect(partial.standings.find(row => row.memberId === driver.id(revealed))).toMatchObject({ status: "eliminated", eliminatedWeek: number, elimination: mode === "tie" ? "tie" : "loss" });
  }

  await driver.beforeKickoff(a.kickoff, report);
  if (number === 1) {
    const beforeLastLock = await driver.week(number);
    expect(beforeLastLock.slate.withoutPick).toEqual([]);
    expect(beforeLastLock.slate.picks.map(row => row.memberId)).toEqual([driver.id("Dee")]);
  }
  await driver.advance(a.kickoff);
  await driver.drainRegistered(report, a.kickoff);
  if (number === 1) {
    const lastLock = await driver.week(number);
    expect(lastLock.slate.missedAt).toBe(a.kickoff);
    expect(lastLock.slate.withoutPick).toEqual([{ memberId: driver.id("Cam"), grade: "miss" }]);
    expect(lastLock.standings.find(row => row.memberId === driver.id("Cam"))).toMatchObject({ status: "eliminated", eliminatedWeek: 1, elimination: "miss" });
    expect(lastLock.slate.settledAt).toBeNull();
  }
  if (number === 18) {
    await driver.compareWeek(report, "beforeLastFinal");
    if (mode === "baseline") {
      const page = driver.page("Cam"); // eliminated members also follow live and archived picks
      await page.goto(`${driver.pool}/picks`);
      await expect(page.getByRole("heading", { name: "Week 18 picks" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Season archive" })).toHaveCount(0);
    }
  }

  await driver.finalizeAt(settleAt(week), report, observations);
  const settled = await driver.compareWeek(report, mode === "tie" ? "weekOneTie" : mode === "wipeout" && number === 18 ? "wipeoutSharedWin" : "final");
  const finals = settled.slate.games.map(game => ({ gameId: game.gameId, result: game.result?.result })).sort((a, b) => a.gameId.localeCompare(b.gameId));
  report.evidence.slateFinals = finals;
  expect(finals).toEqual(week.games.map(game => {
    const { homeScore, awayScore } = gameResults.get(game.id)!;
    return { gameId: game.id, result: { status: "final", homeScore, awayScore,
      ...(mode === "tie" && game.id === b.id ? { homeScore: 17, awayScore: 17 } : {}),
      ...(mode === "wipeout" && number === 18 && game.id === a.id ? { homeScore: 20, awayScore: 27 } : {}) } };
  }).sort((a, b) => a.gameId.localeCompare(b.gameId)));
  expect(settled.slate.scheduleRevision).toBe(number + 1);
  expect(settled.slate.settledAt).toBe(settleAt(week));
  expect(settled.currentWeek).toBe(Math.min(number + 1, 18));
  expect((await driver.replay.drain()).ran).toEqual([]);
  report.comparison = "passed";
}

async function checkSurvivorArchiveAndRollover(driver: SurvivorBrowserReplay, report: SurvivorReport) {
  const closedId = driver.seasonId;
  const closed = await driver.season();
  expect(closed.weeks).toHaveLength(18);
  expect(closed.weeks.map(row => row.settledAt)).toEqual(weeks.map(settleAt));
  const page = driver.page("Cam"); // eliminated members keep access
  const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole("button", { name: "Refresh weekly picks" }).click();
  await page.getByRole("link", { name: "Season archive", exact: true }).click();
  await expect(page).toHaveURL(`${driver.pool}/history/${closedId}`);
  await expect(page.getByRole("heading", { name: "Picks by week" })).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
  const finalTable = page.getByRole("table", { name: "Final standings" });
  await expect(finalTable.getByRole("row", { name: /^Ada Winner/ })).toBeVisible();
  const archiveLink = page.getByRole("link", { name: "View season audit export (JSON)" });
  await expect(archiveLink).toHaveAttribute("href", `/api/p/${survivorSlug}/survivor/seasons/${closedId}/export`);
  const archived = await driver.audit("Cam");
  expect(archived.standings).toEqual(closed.standings);
  expect(archived.slates.flatMap(slate => slate.picks)).toHaveLength(37);
  expect(archived.gradeHistory).toHaveLength(38);
  await page.getByRole("navigation", { name: "Survivor weeks" }).getByRole("link", { name: "Week 18", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Week 18 picks" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Revealed picks" }).getByRole("rowheader")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Save pick" })).toHaveCount(0);
  await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Standings", exact: true }).click();
  await expect(page.getByRole("table", { name: "Final standings" }).getByRole("row", { name: /^Ada Winner/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "View archive", exact: true })).toHaveAttribute("href", `/p/${survivorSlug}/history/${closedId}`);

  const next = rolloverWeeks[0];
  await driver.advance(next.publishAt);
  expect(await driver.replay.publishRolloverSchedule()).toEqual({ published: true });
  await driver.openSeason(rolloverSeasonYear);
  expect(driver.seasonId).not.toBe(closedId);
  expect((await driver.poolView()).closedSeasons.map(season => season.id)).toEqual([closedId]);
  for (const member of members) {
    const view = await driver.week(1, member);
    expect(view).toMatchObject({ state: "active", currentWeek: 1, standings: [], rosterFrozenAt: null, holds: [],
      slate: { picks: [], withoutPick: [], settledAt: null }, viewer: { eligible: true, canSubmit: true, usedTeamIds: [], pick: null } });
    expect(view.slate.games.map(game => game.gameId).sort()).toEqual(gameIds(next.games));
  }
  const rollover: SurvivorWeekReport = { week: 1, comparison: "incomplete", alarms: [], evidence: {} };
  report.rollover = { year: rolloverSeasonYear, week: rollover };
  const opener = next.games[1];
  await driver.beforeKickoff(opener.kickoff, rollover);
  await driver.advance(opener.kickoff);
  await driver.drainRegistered(rollover, opener.kickoff);
  const fresh = await driver.week(1);
  expect(fresh.rosterFrozenAt).toBe(opener.kickoff);
  expect(fresh.standings.map(row => ({ member: driver.member(row.memberId), status: row.status, rank: row.rank, eliminatedWeek: row.eliminatedWeek, elimination: row.elimination })).sort((a, b) => a.member.localeCompare(b.member)))
    .toEqual(members.map(member => ({ member, status: "alive", rank: null, eliminatedWeek: null, elimination: null })));
  expect(fresh.slate.picks).toEqual([]);
  expect(fresh.slate.withoutPick).toEqual([]);
  const after = await driver.audit("Cam", closedId);
  expect(after.standings).toEqual(archived.standings);
  expect(after.slates).toEqual(archived.slates);
  expect(after.gradeHistory).toEqual(archived.gradeHistory);
  rollover.evidence = { rosterFrozenAt: fresh.rosterFrozenAt, members: members.slice(), noPicks: true, oldArchiveUnchanged: true };
  rollover.comparison = "passed";
}

test("Survivor replay: 18 weeks, private picks, archive and clean rollover", async ({ browser, runNflSeasonWorker, survivorReports }) => {
  test.setTimeout(720_000);
  for (const run of [1, 2]) {
    const report: SurvivorReport = { scope: "Survivor 2026 baseline, archive and 2027 rollover", weeks: [] };
    survivorReports.push(report);
    await test.step(`Fresh Survivor season ${run}`, () => runNflSeasonWorker(async ({ baseURL }) => {
      const driver = new SurvivorBrowserReplay(baseURL);
      try {
        await driver.start(browser);
        for (const week of weeks) await test.step(`Week ${week.number}`, () => playSurvivorWeek(driver, week, addWeek(report, week.number)));
        await test.step("Archived final standings and clean 2027 entries", () => checkSurvivorArchiveAndRollover(driver, report));
      } finally { await driver.close(); }
    }));
  }
  expect(survivorReports[1], "fresh storage must reproduce all weekly outcomes and deadlines").toEqual(survivorReports[0]);
});

for (const { mode, title, timeout } of [
  { mode: "tie", title: "Survivor replay: a Week 1 tie eliminates", timeout: 120_000 },
  { mode: "wipeout", title: "Survivor replay: a Week 18 wipeout shares first after the final result", timeout: 420_000 },
] as const) {
  test(title, async ({ browser, runNflSeasonWorker, survivorReports }) => {
    test.setTimeout(timeout);
    const report: SurvivorReport = { scope: `Isolated Survivor ${mode}`, weeks: [] };
    survivorReports.push(report);
    await runNflSeasonWorker(async ({ baseURL }) => {
      const driver = new SurvivorBrowserReplay(baseURL);
      try {
        await driver.start(browser);
        const rounds = mode === "tie" ? weeks.slice(0, 1) : weeks;
        for (const week of rounds) await test.step(`Week ${week.number}`, () => playSurvivorWeek(driver, week, addWeek(report, week.number), mode));
        if (mode === "wipeout") {
          const page = driver.page();
          await page.goto(`${driver.pool}/standings`);
          const table = page.getByRole("table", { name: "Final standings" });
          for (const winner of ["Ada", "Ben"]) {
            const row = table.getByRole("row").filter({ has: page.getByRole("rowheader", { name: winner, exact: true }) });
            await expect(row.getByRole("cell")).toHaveText(["Winner", "Week 18 · Loss", "1"]);
          }
        }
      } finally { await driver.close(); }
    });
  });
}

test("Survivor replay: a corrected result after a downstream lock requires audited review", async ({ browser, runNflSeasonWorker, survivorReports }) => {
  test.setTimeout(180_000);
  const report: SurvivorReport = { scope: "Isolated Survivor late correction and audited downstream eligibility", weeks: [] };
  survivorReports.push(report);
  await runNflSeasonWorker(async ({ baseURL }) => {
    const driver = new SurvivorBrowserReplay(baseURL);
    try {
      await driver.start(browser);
      const [first, second] = weeks;
      const one = addWeek(report, 1);
      const [a, b, , d] = first.games;
      await driver.saveAdaThroughUi(1, a.id, a.home);
      await driver.savePick("Ben", 1, d.id, d.home);
      await driver.savePick("Dee", 1, b.id, b.home);
      await driver.finalizeAt(settleAt(first), one);
      const original = await driver.week(1);
      one.evidence.settled = { adaGrade: original.viewer.pick?.grade, state: original.state, currentWeek: original.currentWeek };
      expect(original).toMatchObject({ state: "active", currentWeek: 2, viewer: { pick: { grade: "win" } } });
      expect((await driver.week(1, "Ben")).viewer.pick?.grade).toBe("win");
      one.comparison = "passed";

      const two = addWeek(report, 2);
      await driver.publishWeek(2);
      const [next] = second.games;
      await driver.saveAdaThroughUi(2, next.id, next.home);
      await driver.savePick("Ben", 2, next.id, next.home);
      await driver.beforeKickoff(next.kickoff, two);
      const correction = [{ id: a.id, at: next.kickoff, homeScore: 17, awayScore: 20 }];
      await driver.advance(next.kickoff);
      await driver.replay.publish(next.kickoff, correction);
      await driver.drainRegistered(two, next.kickoff);
      const held = await driver.week(2);
      expect(held.holds).toHaveLength(1);
      const [hold] = held.holds;
      expect(hold).toMatchObject({ week: 1, kind: "correction_review", gameId: a.id, resolvedAt: null,
        priorResult: { result: { status: "final", homeScore: 27, awayScore: 20 } }, proposedResult: { result: { status: "final", homeScore: 17, awayScore: 20 } } });
      two.evidence.held = { game: a.id, prior: hold.priorResult?.result, proposal: hold.proposedResult?.result };
      expect(held.viewer).toMatchObject({ canSubmit: false, pick: { gameId: next.id, teamId: next.home, revision: 1, editable: false, grade: null } });
      expect((await driver.week(1)).viewer.pick?.grade).toBe("win");
      const reason = "League confirmed the corrected final; reviewed the unchanged locked Week 2 picks.";
      const forbidden = await driver.post("Ben", "/resolutions", { resolution: { action: "apply_correction", holdId: hold.id, reason }, idempotencyKey: "member-cannot-resolve" });
      expect(forbidden.status()).toBe(403);
      const page = driver.page();
      await page.goto(`${driver.pool}/admin/corrections`);
      const panel = page.getByRole("region", { name: "Week 1: Result correction review" });
      await expect(panel.getByText(/Current evidence:/)).toBeVisible();
      await expect(panel.getByText(/Proposed evidence:/)).toBeVisible();
      await panel.getByRole("combobox", { name: "Resolution", exact: true }).selectOption("apply_correction");
      await panel.getByLabel("Resolution reason").fill(reason);
      await panel.getByRole("button", { name: "Resolve hold" }).click();
      await expect(page.getByText("Resolution recorded in the audit history.")).toBeVisible();
      await expect(page.getByRole("region", { name: "Resolution history" }).getByRole("row").filter({ hasText: reason })).toContainText("Ada");
      const resolved = await driver.week(2);
      expect(resolved.state).toBe("active");
      expect(resolved.holds).toEqual([expect.objectContaining({ id: hold.id, actorId: driver.id("Ada"), disposition: "apply_correction", reason, resolvedAt: next.kickoff })]);
      expect(resolved.viewer.pick).toMatchObject({ gameId: next.id, teamId: next.home, revision: 1, grade: "ineligible", editable: false });
      expect((await driver.week(2, "Ben")).viewer.pick).toMatchObject({ gameId: next.id, teamId: next.home, revision: 1, grade: null });
      const correctedWeek = await driver.week(1);
      expect(correctedWeek.viewer.pick?.grade).toBe("loss");
      expect(correctedWeek.standings.find(row => row.memberId === driver.id("Ada"))).toMatchObject({ status: "eliminated", eliminatedWeek: 1, elimination: "loss", rank: null });
      expect(correctedWeek.standings.map(row => row.status)).not.toContain("winner");
      const applied = await driver.audit();
      const grades = applied.gradeHistory.filter(row => row.memberId === driver.id("Ada")).map(({ week, gameId, grade }) => ({ week, gameId, grade }));
      expect(grades).toEqual([{ week: 1, gameId: a.id, grade: "win" }, { week: 1, gameId: a.id, grade: "loss" }, { week: 2, gameId: next.id, grade: "ineligible" }]);
      expect(applied.results.filter(row => row.gameId === a.id).map(row => row.evidence.result)).toEqual([
        { status: "final", homeScore: 27, awayScore: 20 }, { status: "final", homeScore: 17, awayScore: 20 }
      ]);
      await driver.finalizeAt(shiftTime(next.kickoff, 20 * 60_000), two, correction);
      const repoll = await driver.audit();
      expect(repoll.gradeHistory).toEqual(applied.gradeHistory);
      expect(repoll.results).toEqual(applied.results);
      expect(repoll.holds).toEqual(applied.holds);
      expect((await driver.replay.drain()).ran).toEqual([]);
      await driver.finalizeAt(settleAt(second), two, correction);
      const closed = await driver.week(2);
      expect(closed.state).toBe("closed");
      expect(closed.slate.settledAt).toBe(settleAt(second));
      expect(closed.standings.filter(row => row.status === "winner")).toEqual([expect.objectContaining({ memberId: driver.id("Ben"), rank: 1 })]);
      two.evidence.resolved = { reason, grades, duplicateProviderEvidenceUnchanged: true, winner: "Ben" };
      two.comparison = "passed";
    } finally { await driver.close(); }
  });
});

test("Share regression: a legacy season opens, accepts a wager and settles", async ({ browser, runNflSeasonWorker }) => {
  test.setTimeout(180_000);
  await runNflSeasonWorker(async ({ baseURL }) => {
    const replay = new NflSeasonReplay(baseURL);
    const week = weeks[0];
    const game = week.games[1];
    const slug = "replay-legacy-share";
    const pool = `${baseURL}/p/${slug}`;
    const context = await browser.newContext({ timezoneId: "America/Los_Angeles" });
    try {
      await replay.advance(week.publishAt);
      await replay.publish(week.publishAt);
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date(week.publishAt));
      await signUpAndLogIn(page, baseURL, "Share-owner");
      await createPool(page, baseURL, slug, "Replay legacy Share", "share");
      await page.goto(`${pool}/admin/season`);
      await page.getByLabel("Season label").fill("Legacy Share 2026");
      await page.getByRole("button", { name: "Create season" }).click();
      await page.getByRole("button", { name: "Open season" }).click();
      const view = async () => ReadPoolView.parse(await responseJson(await page.request.get(`${baseURL}/api/p/${slug}/view`)));
      await expect.poll(async () => (await view()).activeSeason?.label).toBe("Legacy Share 2026");
      await page.getByRole("link", { name: "Pool home" }).click();
      await page.getByRole("link", { name: "Share orders" }).click();
      await page.getByLabel("Amount").fill("3");
      await page.getByRole("button", { name: "Quote order" }).click();
      await page.getByRole("button", { name: "Confirm order" }).click();
      await expect.poll(async () => (await view()).currentMember.seasonBalances[0]?.availableMicros).toBe("3000000");

      await page.goto(`${pool}/odds`);
      const awayName = displayTeamName("nfl", game.away);
      await page.getByRole("checkbox", { name: `${awayName} +2.5`, exact: true }).check();
      await page.getByLabel(/^Risk in whole shares for .*: spread/).fill("1");
      await page.getByRole("button", { name: "Place bets" }).click();
      await page.getByRole("button", { name: "Place 1 wager" }).click();
      await page.getByRole("link", { name: "My wagers" }).click();
      await expect(page.getByRole("table", { name: "Open bets" })).toBeVisible();
      const wagers = async () => ReadMyWagers.parse(await responseJson(await page.request.get(`${baseURL}/api/p/${slug}/wagers`))).wagers;
      const [opened] = await wagers();
      expect(opened).toMatchObject({ status: "open", riskMicros: "1000000", legs: [{ eventId: game.id, market: "spread", selection: "away" }] });
      expect((await view()).currentMember.seasonBalances[0]?.lockedMicros).toBe("1000000");

      const resultAt = finalAt(game.id);
      await replay.advance(resultAt);
      await page.clock.setFixedTime(new Date(resultAt));
      await replay.publish(resultAt);
      const { pending } = await replay.alarms();
      expect(pending).toEqual([{ poolSlug: slug, deadline: expect.any(String) }]);
      expect((await replay.drain(pending[0])).ran).toContainEqual(pending[0]);
      await page.reload();
      await expect(page.getByRole("table", { name: "Settled bets" })).toBeVisible();
      expect(await wagers()).toEqual([expect.objectContaining({ wagerId: opened.wagerId, status: "won", outcome: "won", settledAt: resultAt,
        legs: [expect.objectContaining({ eventId: game.id, grade: "win", homeScore: 17, awayScore: 21 })] })]);
      expect((await view()).currentMember.seasonBalances[0]?.lockedMicros).toBe("0");
    } finally { await context.close(); }
  });
});
