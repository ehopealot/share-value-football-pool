import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(resolve(import.meta.dirname, "../src/web/pages/MyWagersPage.tsx"), "utf8");
const styles = readFileSync(resolve(import.meta.dirname, "../src/web/styles.css"), "utf8");

describe("My wagers page", () => {
  it("uses the compact Activity-style wager, stake, payout, and P&L layout in each status section", () => {
    expect(source).toMatch(/orderWagers\(selectedWagers\.filter\(\(w\) => w\.status === "open"\)\)/);
    expect(source).toMatch(/orderWagers\(selectedWagers\.filter\(\(w\) => w\.status !== "open"\)\)/);
    expect(source).toContain('<h2 className="activity-member-ribbon">{title}{rows.length > 0 && (projected ? <small');
    expect(source).toContain('<small>Net {formatActivityPerformance(seasonPerformanceMicros(rows))}</small>');
    expect(source).toContain('<table className="activity-table" aria-label={title}><colgroup><col className="activity-start-column"/><col className="activity-wager-column"/><col className="activity-staked-column"/><col className="activity-payout-column"/><col className="activity-pnl-column"/></colgroup>');
    expect(source).toContain('<th>Start</th><th>Wager</th><th>Staked</th><th>Payout</th><th data-projected={projected || undefined}>{projected ? "Proj. P&L" : "P&L"}</th>');
    expect(source).toContain('displayWagerStartTimes(wager)');
    expect(source).toContain('sortWagerLegsByStartTime(wager.legs)');
    expect(source).toContain('import { WagerLine } from "../components/WagerLine"');
    const sharedLine = readFileSync(resolve(import.meta.dirname, "../src/web/components/WagerLine.tsx"), "utf8");
    expect(sharedLine).toContain('formatActivityLeg');
    expect(sharedLine).toContain('activityLegGradeClass(leg.grade)');
    expect(sharedLine).toContain('className={activityLegGradeClass(leg.grade)}');
    expect(sharedLine).toContain('<strong key={index}>{segment.text}</strong>');
    expect(source).toContain('import { WagerStake as Staked } from "../components/WagerStake";');
    expect(source).toContain('<Staked wager={wager}/>');
    expect(source).toContain('className="wager-start-time"');
    expect(source).toContain('<td><span className="wager-start-time">{starts[index]}</span><span className="wager-start-time-mobile">{mobileStarts[index]}</span></td><td><MatchupLegLink slug={slug} leg={leg}><WagerLine leg={leg} wagerType={wager.type}/></MatchupLegLink></td>');
    expect(source).toContain('rowSpan={legs.length}');
    expect(source).toContain('activity-wager-leg-row-leading');
    expect(source).toContain('<td className={activityWagerPerformanceClass(wager)} rowSpan={legs.length}>{projection ?? formatActivityWagerPerformance(wager)}</td>');
  });

  it("defaults to the current week while offering All weeks before its wager weeks", () => {
    expect(source).toContain('const currentWeek = weekStartOf(new Date()).toISOString();');
    expect(source).toContain('wagerWeekOptions(data?.wagers.map((wager) => wager.weekStart) ?? [], currentWeek)');
    expect(source).toContain('const week = selectedWeekOrCurrent(selectedWeek, weeks, currentWeek);');
    expect(source).toContain('<option value={ALL_WEEKS_VALUE}>All weeks</option>{weeks.map');
    expect(source).toContain('week === undefined ? data.wagers : data.wagers.filter((wager) => wager.weekStart === week)');
  });

  it("uses a My Bets page title while section names appear only in their ribbons", () => {
    expect(source).toContain('<h1>My Bets</h1>');
    expect(source).not.toContain('<h2>Open bets</h2>');
    expect(source).not.toContain('<h2>Settled bets</h2>');
  });

  it("keeps My Bets kickoffs aligned with their wager lines", () => {
    expect(styles).toContain('.wager-start-time { display: block; white-space: nowrap; }');
    expect(styles).toContain('.my-wagers-page .activity-leg-loss, .my-wagers-page .activity-leg-win, .my-wagers-page .activity-leg-push, .my-wagers-page .activity-leg-neutral { white-space: nowrap; }');
    expect(styles).toContain('.activity-start-column { width: 7rem; }');
    expect(styles).not.toContain('.my-wagers-page .activity-start-column');
    expect(styles).toContain('.my-wagers-page .activity-wager-column { overflow-wrap: anywhere; }');
    expect(styles).not.toContain('.my-wagers-page .activity-wager-column { width: 52%; }');
    expect(styles).toMatch(/^\.activity-leg-loss \{ color: #b42318; \}$/m);
    expect(styles).toMatch(/^\.activity-leg-win \{ color: #137333; \}$/m);
    expect(styles).toMatch(/^\.activity-leg-push \{ color: #1a73e8; \}$/m);
    expect(styles).toMatch(/^\.activity-performance-refunded \{ color: #1a73e8; \}$/m);
    expect(styles).toMatch(/^\.activity-leg-neutral \{ color: var\(--ink\); \}$/m);
  });
});
