import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadSurvivorWeek } from "../src/contracts/survivor";
import { api, survivorCommandRecovery } from "../src/web/api";
import { NewPoolForm } from "../src/web/pages/NewPoolPage";
import { PoolNavigation } from "../src/web/components/Layout";
import { SurvivorHoldNotices, SurvivorStandingsTable } from "../src/web/pages/SurvivorSeasonPage";
import { SurvivorAdminSeasonPage, survivorHoldActions } from "../src/web/pages/SurvivorAdminPage";
import { SurvivorMatchups, SurvivorRevealedPicks } from "../src/web/pages/WeeklyPicksPage";

const at = "2026-09-10T23:00:00.000Z";
const week = ReadSurvivorWeek.parse({
  seasonId: "season", commandVersion: "1", state: "active", currentWeek: 2, rosterFrozenAt: at, weeks: [], activeCount: 1, holds: [],
  standings: [
    { memberId: "ada", displayName: "Ada", status: "alive", rank: null, eliminatedWeek: null, elimination: null },
    { memberId: "ben", displayName: "Ben", status: "eliminated", rank: null, eliminatedWeek: 1, elimination: "miss" }
  ], asOf: at, timeZone: "America/Los_Angeles",
  viewer: { eligible: true, canSubmit: true, usedTeamIds: ["TEN"], pick: { memberId: "ada", gameId: "game", teamId: "TB", savedAt: at, grade: null, revision: 2, editable: true, needsReplacement: false } },
  slate: { week: 2, openedAt: at, settledAt: null, missedAt: null, missesWaived: false, scheduleRevision: 1, nextLockAt: "2026-09-11T00:00:00.000Z", picks: [], withoutPick: [], games: [
    { gameId: "game", homeTeamId: "TEN", awayTeamId: "TB", homeTeamName: "Titans", awayTeamName: "Buccaneers", kickoff: "2026-09-11T00:00:00.000Z", lockAt: "2026-09-11T00:00:00.000Z", status: "scheduled", available: true, result: null }
  ] }
});
const pool = { pool: { poolType: "survivor" as const, poolId: "pool", slug: "pool", name: "Survivor pool", commissionerId: "ada", signupsOpen: true, commissionerNotice: null, commissionerRules: null }, currentMember: { memberId: "ada", role: "commissioner" as const, hasUnreadBoard: true }, commandVersion: "1", activeSeason: null, nextDraftSeason: null, closedSeasons: [], members: [] };

afterEach(() => vi.unstubAllGlobals());

describe("Survivor browser contracts", () => {
  it("renders both formats immediately with Share selected before any options request", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(NewPoolForm)));
    expect(html).toContain('<option value="share" selected="">Share</option>');
    expect(html).toContain('<option value="survivor">NFL Survivor</option>');
  });
  it("uses the authorized format for the ribbon without any Share links", () => {
    const markup = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(PoolNavigation, { slug: "pool", view: pool })));
    expect(markup).toContain("Weekly picks");
    expect(markup).toContain("Message board");
    expect(markup).not.toMatch(/Odds board|My bets|Activity|Live/);
  });

  it("never treats a denied Share member read as a Survivor format detection", async () => {
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ code: "FORBIDDEN" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ code: "WRONG_POOL_FORMAT" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json(pool));
    vi.stubGlobal("fetch", mock);
    await expect(api.memberPoolView("pool")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mock).toHaveBeenCalledTimes(1);
    await expect(api.memberPoolView("pool")).resolves.toEqual(pool);
    expect(mock.mock.calls.map(call => call[0])).toEqual(["/api/p/pool/view", "/api/p/pool/view", "/api/p/pool/survivor/view"]);
  });

  it("disables used teams and never promotes the viewer's private receipt to the revealed table", () => {
    const matchups = renderToStaticMarkup(createElement(SurvivorMatchups, { data: week, onSelect: () => undefined }));
    expect(matchups).toMatch(/<input[^>]*aria-label="Pick Titans \(used\)"[^>]*disabled/);
    expect(matchups).toContain('type="radio"');
    expect(matchups).toContain("Pick Buccaneers");
    const publicPicks = renderToStaticMarkup(createElement(SurvivorRevealedPicks, { data: week }));
    expect(publicPicks).not.toMatch(/Ada|Buccaneers/);
    expect(renderToStaticMarkup(createElement(SurvivorStandingsTable, { data: week }))).toContain("Week 1 · No pick");
  });

  it("renders closed weeks as read-only and gives winners their final rank", () => {
    const closed: ReadSurvivorWeek = { ...week, state: "closed", viewer: { ...week.viewer, canSubmit: false },
      standings: [{ ...week.standings[0], status: "winner", rank: 1 }],
      slate: { ...week.slate, picks: [{ memberId: "ada", gameId: "game", teamId: "TB", savedAt: at, grade: "win" }] } };
    expect(renderToStaticMarkup(createElement(SurvivorMatchups, { data: closed, onSelect: () => undefined }))).not.toContain('type="radio"');
    expect(renderToStaticMarkup(createElement(SurvivorRevealedPicks, { data: closed }))).toContain("<td>Buccaneers</td><td>Win</td>");
    expect(renderToStaticMarkup(createElement(SurvivorStandingsTable, { data: closed }))).toMatch(/Final standings.*Winner.*<td>1<\/td>/);
  });

  it("withholds season controls from members and limits resolution actions to the observed hold kind", () => {
    const renderAdmin = (role: "member" | "commissioner") => renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(SurvivorAdminSeasonPage, {
      slug: "pool", view: { ...pool, currentMember: { ...pool.currentMember, role } }, refreshPool: () => undefined
    })));
    expect(renderAdmin("member")).not.toContain("NFL season year");
    expect(renderAdmin("commissioner")).toContain("NFL season year");
    expect(renderAdmin("commissioner")).not.toMatch(/Share orders|Super Bowl|Default order/);
    const hold = { id: 1, week: 2, gameId: null, proposedResult: null, priorResult: null, createdAt: at, resolvedAt: null, actorId: null, disposition: null, reason: null };
    expect(survivorHoldActions({ ...hold, kind: "delayed_results" })).toEqual(["acknowledge_delay"]);
    expect(survivorHoldActions({ ...hold, kind: "no_eligible_games" })).toEqual(["resume_week", "waive_misses"]);
    expect(survivorHoldActions({ ...hold, kind: "correction_review" })).toEqual(["apply_correction", "keep_result"]);
    expect(survivorHoldActions({ ...hold, kind: "correction_review", resolvedAt: at })).toEqual([]);
    const restored = { ...hold, kind: "schedule_restoration" as const, gameId: "game", scheduleRevision: 3 };
    expect(survivorHoldActions(restored)).toEqual(["apply_correction", "keep_result"]);
    const publicNotice = renderToStaticMarkup(createElement(SurvivorHoldNotices, { slug: "pool", commissioner: false, data: { ...week, holds: [restored] } }));
    expect(publicNotice).toContain("After a later lock, the settled result stays in place.");
    expect(publicNotice).not.toContain("Review results and holds");
  });

  it("submits the observed revision and rejects a mismatched success receipt", async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ commandVersion: "1", seasonId: "wrong", week: 2, revision: 3, gameId: "game", teamId: "TB", savedAt: at }));
    vi.stubGlobal("fetch", mock);
    const body = { gameId: "game", teamId: "TB" as const, expectedRevision: 2, idempotencyKey: "frozen-key" };
    const failure = api.saveSurvivorPick("pool", "season", 2, body);
    await expect(failure).rejects.toMatchObject({ code: "SURVIVOR_RESPONSE_MISMATCH" });
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual(body);
    expect(mock.mock.calls[0][0]).toBe("/api/p/pool/survivor/seasons/season/weeks/2/pick");
  });

  it("never replays stale or locked choices but allows exact retries for unknown outcomes", () => {
    expect(survivorCommandRecovery({ code: "SURVIVOR_REVISION_STALE", status: 400 })).toBe("refresh");
    expect(survivorCommandRecovery({ code: "SURVIVOR_PICK_LOCKED", status: 400 })).toBe("refresh");
    expect(survivorCommandRecovery({ code: "SURVIVOR_RESULT_STALE", status: 400 })).toBe("refresh");
    expect(survivorCommandRecovery({ code: "POOL_UNAVAILABLE", status: 503 })).toBe("retry");
  });
});

it("only accepts a ready creation receipt and preserves the exact creation terms on retry", async () => {
  const base = { slug: "new-test-pool", poolType: "share" };
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...base, status: "initializing" }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ code: "POOL_INITIALIZING" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...base, status: "ready" }, { status: 201 }));
  vi.stubGlobal("fetch", mock);
  const command = { slug: base.slug, poolName: "New test pool", password: "test-password", idempotencyKey: "same-command" };
  await expect(api.createPool(command)).rejects.toMatchObject({ code: "POOL_INITIALIZING", status: 503 });
  await expect(api.createPool(command)).rejects.toMatchObject({ code: "POOL_INITIALIZING", status: 503 });
  await expect(api.createPool(command)).resolves.toMatchObject({ slug: base.slug, status: "ready" });
  expect(mock.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([command, command, command]);
});

it("offers a reasoned draft abandonment only to the commissioner, without offering an overlapping open", () => {
  const draft = { id: "draft", label: "Future draft", nflSeasonYear: 2027, rulesetVersion: "SURVIVOR_V1" as const, createdAt: at, state: "draft" as const, openedAt: null, closedAt: null };
  const renderAdmin = (role: "member" | "commissioner", hasActiveSeason: boolean) => renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(SurvivorAdminSeasonPage, {
    slug: "pool", view: { ...pool, currentMember: { ...pool.currentMember, role }, nextDraftSeason: draft,
      activeSeason: hasActiveSeason ? { ...draft, id: "season", nflSeasonYear: 2026, state: "active", openedAt: at } : null }, refreshPool: () => undefined
  })));
  expect(renderAdmin("commissioner", false)).toContain("Open season");
  expect(renderAdmin("commissioner", true)).not.toContain(">Open season<");
  expect(renderAdmin("commissioner", true)).toMatch(/Reason for abandoning.*Abandon draft/);
  expect(renderAdmin("member", true)).not.toContain("Abandon draft");
});
