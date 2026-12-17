import { randomUUID } from "node:crypto";
import type { APIResponse, Browser, BrowserContext, Page } from "@playwright/test";
import { ReadSurvivorPoolView } from "../../../src/contracts/http";
import { ReadSurvivorSeason, ReadSurvivorWeek, SurvivorAuditExport, SurvivorPickSaved } from "../../../src/contracts/survivor";
import { nflTeamId, nflTeamName } from "../../../src/odds/nfl-schedule";
import { expect } from "../local-worker";
import { rosters } from "./actions";
import { checkWeek, type SurvivorCheckpoint } from "./answers";
import { NflSeasonReplay } from "./replay";
import { replaySeasonYear, weeks } from "./schedule";
import type { ReplayObservation } from "./feed";

export const members = rosters.survivor.members;
export type Member = typeof members[number];
export const survivorSlug = "replay-survivor";
export const poolPassword = "test-pool-password";
export const shiftTime = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
export const fixtureTeamName = (teamId: string) => nflTeamName(nflTeamId.parse(teamId));

export async function responseJson(response: APIResponse, status = 200): Promise<unknown> {
  expect(response.status(), `${response.url()}: ${await response.text()}`).toBe(status);
  return response.json();
}

export async function signUpAndLogIn(page: Page, origin: string, name: string) {
  const email = `${name.toLowerCase()}@nfl-replay.test`;
  const password = "nfl-replay-test-password";
  await page.goto(`${origin}/sign-up`);
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("link", { name: "log in", exact: true }).click();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("heading", { name: "Your pools" })).toBeVisible();
}

export async function createPool(page: Page, origin: string, slug: string, name: string, format: "share" | "survivor") {
  await page.goto(`${origin}/pools/new`);
  if (format === "survivor") await page.getByLabel("Pool format").selectOption("survivor");
  else await expect(page.getByLabel("Pool format")).toHaveValue("share"); // legacy body omits poolType
  await page.getByLabel("Pool name").fill(name);
  await page.getByLabel("Pool web address").fill(slug);
  await page.getByLabel("Join password").fill(poolPassword);
  await page.getByRole("button", { name: "Create pool" }).click();
  await expect(page).toHaveURL(`${origin}/p/${slug}/${format === "survivor" ? "overview" : "odds"}`);
}

export type SurvivorWeekReport = {
  week: number;
  comparison: "incomplete" | "passed";
  alarms: Array<{ ranAt: string; deadline: string }>;
  evidence: Record<string, unknown>;
};

export class SurvivorBrowserReplay {
  readonly replay: NflSeasonReplay;
  readonly pool: string;
  private readonly api: string;
  private readonly contexts: BrowserContext[] = [];
  private readonly pages = new Map<Member, Page>();
  private readonly ids = new Map<Member, string>();
  seasonId = "";

  constructor(readonly origin: string) {
    this.replay = new NflSeasonReplay(origin);
    this.pool = `${origin}/p/${survivorSlug}`;
    this.api = `${origin}/api/p/${survivorSlug}/survivor`;
  }

  page(member: Member = "Ada") { return this.pages.get(member)!; }
  id(member: Member) { return this.ids.get(member)!; }
  member(id: string) {
    const match = members.find(member => this.id(member) === id);
    if (!match) throw new Error(`Unexpected Survivor member ${id}`);
    return match;
  }
  close() { return Promise.all(this.contexts.map(context => context.close())); }

  async start(browser: Browser) {
    const start = weeks[0].publishAt;
    await this.replay.advance(start);
    expect(await this.replay.publishSchedule()).toEqual({ published: true });
    await this.publishWeek(1);
    for (const member of members) {
      const context = await browser.newContext({ timezoneId: "America/Los_Angeles" });
      this.contexts.push(context);
      const page = await context.newPage();
      this.pages.set(member, page);
      await page.clock.setFixedTime(new Date(start));
      await signUpAndLogIn(page, this.origin, member);
      if (member === "Ada") {
        await createPool(page, this.origin, survivorSlug, "NFL replay Survivor", "survivor");
      } else {
        await page.goto(this.pool);
        await page.getByLabel("Pool password").fill(poolPassword);
        await page.getByRole("button", { name: "Join pool" }).click();
        await expect(page).toHaveURL(`${this.pool}/overview`);
      }
      const { currentMember } = await this.poolView(member);
      expect(currentMember.role).toBe(member === "Ada" ? "commissioner" : "member");
      this.ids.set(member, currentMember.memberId);
    }
    expect(new Set(this.ids.values()).size).toBe(4);
    await this.openSeason(replaySeasonYear);
  }

  async advance(at: string) {
    await this.replay.advance(at);
    await Promise.all([...this.pages.values()].map(page => page.clock.setFixedTime(new Date(at))));
  }

  async publishWeek(week: number, observations?: readonly ReplayObservation[]) {
    const at = weeks[week - 1].publishAt;
    await this.advance(at);
    await this.replay.publish(at, observations);
    expect(await this.replay.publishSchedule(week)).toEqual({ published: true });
  }

  async drainRegistered(report: SurvivorWeekReport, expected?: string) {
    const { currentTime, pending } = await this.replay.alarms();
    expect(pending, `Week ${report.week}: registration at ${currentTime}`).toEqual([{ poolSlug: survivorSlug, deadline: expected ?? expect.any(String) }]);
    const [alarm] = pending;
    expect(alarm.deadline <= currentTime, `Week ${report.week}: ${alarm.deadline} is not due at ${currentTime}`).toBe(true);
    expect((await this.replay.drain(alarm)).ran).toContainEqual(alarm);
    report.alarms.push({ ranAt: currentTime, deadline: alarm.deadline });
  }

  async beforeKickoff(at: string, report: SurvivorWeekReport) {
    await this.advance(shiftTime(at, -1));
    const { currentTime, pending } = await this.replay.alarms();
    // Coalesce periodic refreshes into one overdue wakeup immediately before the lock.
    if (pending[0]?.deadline && pending[0].deadline <= currentTime) await this.drainRegistered(report);
    expect((await this.replay.alarms()).pending).toEqual([{ poolSlug: survivorSlug, deadline: at }]);
  }

  async finalizeAt(at: string, report: SurvivorWeekReport, observations?: readonly ReplayObservation[]) {
    await this.advance(at);
    // First publish the complete external observation; only then run the already-registered wakeup.
    await this.replay.publish(at, observations);
    await this.drainRegistered(report);
  }

  poolView(member: Member = "Ada") {
    return this.page(member).request.get(`${this.api}/view`).then(response => responseJson(response)).then(ReadSurvivorPoolView.parse);
  }
  private seasonPath(seasonId: string) { return `${this.api}/seasons/${seasonId}`; }
  season(member: Member = "Ada", seasonId = this.seasonId) {
    return this.page(member).request.get(this.seasonPath(seasonId)).then(response => responseJson(response)).then(ReadSurvivorSeason.parse);
  }
  week(week: number, member: Member = "Ada", seasonId = this.seasonId) {
    return this.page(member).request.get(`${this.seasonPath(seasonId)}/weeks/${week}`).then(response => responseJson(response)).then(ReadSurvivorWeek.parse);
  }
  audit(member: Member = "Ada", seasonId = this.seasonId) {
    return this.page(member).request.get(`${this.seasonPath(seasonId)}/export`).then(response => responseJson(response)).then(SurvivorAuditExport.parse);
  }
  post(member: Member, suffix: string, data: object) {
    return this.page(member).request.post(`${this.seasonPath(this.seasonId)}${suffix}`, { data, headers: { origin: this.origin } });
  }

  async openSeason(year: number) {
    const page = this.page();
    await page.goto(`${this.pool}/admin/season`);
    await page.getByLabel("Season label").fill(`Replay ${year}`);
    await page.getByLabel("NFL season year").fill(String(year));
    await page.getByRole("button", { name: "Create season" }).click();
    await page.getByRole("button", { name: "Open season" }).click();
    await expect(page.getByText("Season opened. Week 1 picks are available.")).toBeVisible();
    await expect(page.getByText(`Active season: Replay ${year}`, { exact: false })).toBeVisible();
    const { activeSeason } = await this.poolView();
    expect(activeSeason).toMatchObject({ nflSeasonYear: year, rulesetVersion: "SURVIVOR_V1", state: "active" });
    this.seasonId = activeSeason!.id;
  }

  async savePick(member: Member, week: number, gameId: string, teamId: string, reject?: string) {
    const expectedRevision = (await this.week(week, member)).viewer.pick?.revision ?? 0;
    const response = await this.post(member, `/weeks/${week}/pick`, { gameId, teamId, expectedRevision, idempotencyKey: randomUUID() });
    if (reject) expect(await responseJson(response, 400)).toEqual({ code: reject });
    else expect(SurvivorPickSaved.parse(await responseJson(response))).toMatchObject({ week, gameId, teamId, revision: expectedRevision + 1 });
  }

  async saveAdaThroughUi(week: number, gameId: string, teamId: string, repeatedTeam?: string) {
    const page = this.page();
    const team = fixtureTeamName(teamId);
    await page.goto(`${this.pool}/picks`);
    await expect(page.getByRole("heading", { name: `Week ${week} picks` })).toBeVisible();
    if (repeatedTeam) await expect(page.getByRole("radio", { name: `Pick ${fixtureTeamName(repeatedTeam)} (used)`, exact: true })).toBeDisabled();
    await page.getByRole("radio", { name: `Pick ${team}`, exact: true }).check();
    await page.getByRole("button", { name: "Save pick", exact: true }).click();
    await page.getByRole("button", { name: "Confirm pick", exact: true }).click();
    await expect(page.getByText(`Pick saved: ${team}.`)).toBeVisible();
    await page.reload();
    const ownSection = page.locator("section").filter({ has: page.getByRole("heading", { name: "Your pick", exact: true }) });
    await expect(ownSection.getByText(team, { exact: true })).toBeVisible();
    expect((await this.week(week)).viewer.pick).toMatchObject({ memberId: this.id("Ada"), gameId, teamId, revision: 1, grade: null });
  }

  async compareWeek(report: SurvivorWeekReport, checkpoint: SurvivorCheckpoint = "final") {
    const number = report.week;
    const privateReads = await Promise.all(members.map(member => this.week(number, member)));
    const [ada] = privateReads;
    const pending = checkpoint === "beforeLastFinal";
    for (const view of privateReads) {
      expect(view.slate.picks, `Week ${number}: shared picks must agree across sessions`).toEqual(ada.slate.picks);
      expect(view.slate.withoutPick).toEqual(ada.slate.withoutPick);
      expect(view.standings).toEqual(ada.standings);
    }
    const actual = {
      picks: ada.slate.picks.map(row => ({ member: this.member(row.memberId), gameId: row.gameId, team: row.teamId, grade: row.grade ?? "pending" }))
        .sort((a, b) => a.member.localeCompare(b.member) || a.gameId.localeCompare(b.gameId)),
      standings: ada.standings.map(row => {
        const member = this.member(row.memberId);
        const own = privateReads[members.indexOf(member)].viewer;
        return { member, used: own.usedTeamIds, status: pending && row.status === "alive" && own.pick?.grade === null ? "pending" : row.status,
          eliminatedWeek: row.eliminatedWeek, reason: row.elimination };
      }).sort((a, b) => a.member.localeCompare(b.member))
    };
    const ranks = Object.fromEntries(ada.standings.map(row => [this.member(row.memberId), row.rank]));
    const misses = ada.slate.withoutPick.map(row => ({ member: this.member(row.memberId), grade: row.grade }));
    report.evidence[checkpoint] = { at: ada.asOf, state: ada.state, currentWeek: ada.currentWeek, settledAt: ada.slate.settledAt, ranks, misses, ...actual };
    checkWeek("survivor", number, actual, checkpoint);
    expect(misses).toEqual(number === 1 ? [{ member: "Cam", grade: "miss" }] : []);
    expect(ada.standings.every(row => row.displayName === this.member(row.memberId))).toBe(true);
    if (number < 18 || pending) {
      expect(ada.state).toBe("active");
      expect(ada.activeCount).toBe(pending ? 1 : 2);
      expect(ranks).toEqual({ Ada: null, Ben: null, Cam: null, Dee: null });
    } else {
      const wipeout = checkpoint === "wipeoutSharedWin";
      expect(ada.state).toBe("closed");
      expect(ada.activeCount).toBe(wipeout ? 0 : 1);
      expect(ranks).toEqual({ Ada: 1, Ben: wipeout ? 1 : 2, Cam: 3, Dee: 3 });
    }
    return ada;
  }
}
