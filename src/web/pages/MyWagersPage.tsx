import { useLiveScores } from "../use-live-scores";
import { emptyScores, projectedMicros, projectionSummary, formatProjection } from "../projected-pnl";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { api, errorMessage } from "../api";
import { Layout } from "../components/Layout";
import { formatMicros, parseIntegerText } from "../../domain/fixed-point";
import { weekNumberLabel, weekStartOf } from "../../domain/betting-week";
import { seasonPerformanceMicros } from "../profile-presentation";
import { activityWagerPerformanceClass, formatActivityPerformance, formatActivityWagerPerformance } from "../activity-presentation";
import { ALL_WEEKS_VALUE, selectedWeekOrCurrent, wagerWeekOptions } from "../week-picker-presentation";
import { displayWagerDateLabel, displayWagerStartTimeOnly, displayWagerStartTimes, sortWagerLegsByStartTime, sortWagersByAnchorTime, sortWagersByStartTime, ticketReturns } from "../wager-presentation";
import { useCompactWagerViewport } from "../mobile-viewport";
import { MatchupHint, MatchupLegLink } from "../components/MatchupLegLink";
import { WagerLine } from "../components/WagerLine";
import { WagerStake as Staked } from "../components/WagerStake";

type Wager = import("../../contracts/http").ReadMyWagers["wagers"][number];

const shares = (value: string) => formatMicros(parseIntegerText(value), 2);

function WagerRows({ wager, slug = "", projection }: { wager: Wager; slug?: string; projection?: string }) {
  const payout = wager.status === "open" ? ticketReturns(wager.riskMicros, wager.acceptedOdds).total : shares(wager.returnMicros);
  const legs = sortWagerLegsByStartTime(wager.legs);
  const starts = displayWagerStartTimes(wager);
  const mobileStarts = displayWagerStartTimeOnly(wager);
  const legRowClass = (index: number) => [index > 0 && "activity-wager-leg-row", index < legs.length - 1 && "activity-wager-leg-row-leading"].filter(Boolean).join(" ") || undefined;
  return <>{legs.map((leg, index) => <tr key={`${wager.wagerId}:${leg.eventId}:${leg.market}:${leg.selection}:${index}`} className={legRowClass(index)}><td><span className="wager-start-time">{starts[index]}</span><span className="wager-start-time-mobile">{mobileStarts[index]}</span></td><td><MatchupLegLink slug={slug} leg={leg}><WagerLine leg={leg} wagerType={wager.type}/></MatchupLegLink></td>{index === 0 && <><td rowSpan={legs.length}><Staked wager={wager}/></td><td rowSpan={legs.length}>{payout}</td><td className={activityWagerPerformanceClass(wager)} rowSpan={legs.length}>{projection ?? formatActivityWagerPerformance(wager)}</td></>}</tr>)}</>;
}

export function MyWagersPage() {
  const { slug = "" } = useParams();
  const [data, setData] = useState<import("../../contracts/http").ReadMyWagers>();
  const [selectedWeek, setSelectedWeek] = useState("");
  const [error, setError] = useState("");
  const compact = useCompactWagerViewport();
  useEffect(() => { void api.wagers(slug).then(setData).catch((e) => setError(errorMessage(e))); }, [slug]);
  const currentWeek = weekStartOf(new Date()).toISOString();
  const weeks = wagerWeekOptions(data?.wagers.map((wager) => wager.weekStart) ?? [], currentWeek);
  const week = selectedWeekOrCurrent(selectedWeek, weeks, currentWeek);
  const snapshot = useLiveScores(slug, data?.wagers, week);
  if (error) return <Layout><p role="alert" tabIndex={-1} className="error-summary">{error}</p><Link to={`/p/${slug}/odds`}>Return to games</Link></Layout>;
  if (!data) return <Layout><p role="status">Loading bets…</p></Layout>;
  const selectedWagers = week === undefined ? data.wagers : data.wagers.filter((wager) => wager.weekStart === week);
  const orderWagers = (rows: Wager[]) => compact ? sortWagersByAnchorTime(rows) : sortWagersByStartTime(rows);
  const open = orderWagers(selectedWagers.filter((w) => w.status === "open"));
  const settled = orderWagers(selectedWagers.filter((w) => w.status !== "open"));
  const projections = new Map(open.map(wager => [wager.wagerId, projectedMicros(wager, snapshot?.scores ?? emptyScores)]));
  const table = (title: string, rows: Wager[], projected = false) => <section className="activity-member-section"><h2 className="activity-member-ribbon">{title}{rows.length > 0 && (projected ? <small title="Sum of bets with a current projection">{projectionSummary(projections.values())}</small> : <small>Net {formatActivityPerformance(seasonPerformanceMicros(rows))}</small>)}</h2>{rows.length ? <div className="table-scroll" tabIndex={0}><table className="activity-table" aria-label={title}><colgroup><col className="activity-start-column"/><col className="activity-wager-column"/><col className="activity-staked-column"/><col className="activity-payout-column"/><col className="activity-pnl-column"/></colgroup><thead><tr><th>Start</th><th>Wager</th><th>Staked</th><th>Payout</th><th data-projected={projected || undefined}>{projected ? "Proj. P&L" : "P&L"}</th></tr></thead><tbody>{rows.flatMap((wager, index) => { const date = displayWagerDateLabel(wager); const showDate = index === 0 || date !== displayWagerDateLabel(rows[index - 1]!); return [...(showDate ? [<tr className="wager-date-row" key={`${wager.wagerId}:date`}><th colSpan={5}>{date}</th></tr>] : []), <WagerRows key={wager.wagerId} wager={wager} slug={slug} projection={projected ? formatProjection(projections.get(wager.wagerId)) : undefined}/>]; })}</tbody></table></div> : <p>No {title.toLowerCase()}.</p>}</section>;
  return <Layout><div className="my-wagers-page"><h1>My Bets</h1><p>Bets cannot be canceled after placement.</p><label>Week <select value={week ?? ALL_WEEKS_VALUE} onChange={(event) => setSelectedWeek(event.target.value)}><option value={ALL_WEEKS_VALUE}>All weeks</option>{weeks.map((start) => <option key={start} value={start}>{weekNumberLabel(start)}</option>)}</select></label>{(week === undefined || week === currentWeek) && <MatchupHint/>}{table("Open bets", open, true)}{table("Settled bets", settled)}<Link to={`/p/${slug}/odds`}>Return to games</Link></div></Layout>;
}
