import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { api, errorMessage } from "../api";
import { completedSeason, Offseason, SeasonPicker } from "./SeasonResults";
import { Layout } from "../components/Layout";
import { formatMicros, parseIntegerText } from "../../domain/fixed-point";
import { formatCurrentShareValue } from "../share-value";
import { weekNumberLabel } from "../../domain/betting-week";
import { ALL_WEEKS_VALUE } from "../week-picker-presentation";

const shares = (value: string, decimals: 2 | 4 = 2) => formatMicros(parseIntegerText(value), decimals);
type StandingsResponse = import("../../contracts/http").ReadStandings;
type Standings = StandingsResponse["standings"];
type WeeklyChanges = StandingsResponse["weeklyChanges"];

export type StandingsSortKey = "rank" | "displayName" | "lockedMicros" | "totalMicros" | "notionalValueMicros" | "gainMicros" | "riskedMicros";
export type StandingsSort = { key: StandingsSortKey; ascending: boolean };
/** Rank order is the server's authoritative gain-ranked order and the table's default. */
export const defaultStandingsSort: StandingsSort = { key: "rank", ascending: true };

/** Text columns start ascending on first click; numeric holdings default to biggest-first. */
export function toggleStandingsSort(current: StandingsSort, key: StandingsSortKey): StandingsSort {
  return current.key !== key ? { key, ascending: key === "rank" || key === "displayName" } : { key, ascending: !current.ascending };
}

export function sortStandings(standings: Standings, sort: StandingsSort): Standings {
  const value = (row: Standings[number]): string | bigint => sort.key === "displayName" ? row.displayName : sort.key === "rank" ? BigInt(row.rank) : parseIntegerText(row[sort.key]);
  return standings.slice().sort((left, right) => {
    const first = value(left); const second = value(right);
    const compared = typeof first === "string" ? first.localeCompare(String(second)) : first === second ? 0 : first > (second as bigint) ? 1 : -1;
    // Rank breaks every tie (localeCompare returns numeric 0) so every ordering stays deterministic.
    return compared === 0 ? left.rank - right.rank : sort.ascending ? compared : -compared;
  });
}

const standingsHeaders: Array<[StandingsSortKey, string]> = [["rank", "Rank"], ["displayName", "Member"], ["lockedMicros", "Locked"], ["totalMicros", "Total"], ["notionalValueMicros", "Notional value"], ["gainMicros", "SVG"], ["riskedMicros", "Risked"]];
const weeklyStandingsHeaders = standingsHeaders.filter(([key]) => key === "rank" || key === "displayName" || key === "gainMicros" || key === "riskedMicros");

/** A weekly view cannot retain a sort for a holding column it does not show. */
export function standingsSortForView(sort: StandingsSort, weekly: boolean): StandingsSort {
  return weekly && !weeklyStandingsHeaders.some(([key]) => key === sort.key) ? defaultStandingsSort : sort;
}

/** A week changes only the two period metrics; rank and holdings remain season-wide. */
export function standingsForWeek(standings: Standings, weeklyChanges: WeeklyChanges, weekStart: string | undefined): Standings {
  if (weekStart === undefined) return standings;
  const changes = new Map(weeklyChanges.find((week) => week.weekStart === weekStart)?.members.map((member) => [member.userId, member]) ?? []);
  return standings.map((row) => {
    const change = changes.get(row.userId);
    return change ? { ...row, gainMicros: change.gainMicros, riskedMicros: change.riskedMicros } : row;
  });
}

export function StandingsTable({ standings, memberProfilePath, weekly = false }: { standings: Standings; memberProfilePath?: (userId: string) => string; weekly?: boolean }) {
  const [sort, setSort] = useState(defaultStandingsSort);
  const visibleSort = standingsSortForView(sort, weekly);
  const headers = weekly ? weeklyStandingsHeaders : standingsHeaders;
  return <section className="table-ribbon-section"><h2 className="table-ribbon">Active season holdings</h2><div className="table-scroll" tabIndex={0}><table className={`standings-table${weekly ? " standings-weekly-table" : ""}`}><thead><tr>{headers.map(([key, label]) => <th key={key} aria-sort={visibleSort.key === key ? visibleSort.ascending ? "ascending" : "descending" : "none"}><button type="button" className="standings-sort" onClick={() => setSort(toggleStandingsSort(visibleSort, key))}>{label}</button></th>)}</tr></thead><tbody>{sortStandings(standings, visibleSort).map((row) => <tr key={row.userId}><td>{row.rank}</td><th scope="row">{memberProfilePath ? <Link to={memberProfilePath(row.userId)}>{row.displayName}</Link> : row.displayName}</th>{!weekly && <><td>{shares(row.lockedMicros)}</td><td>{shares(row.totalMicros)}</td><td>{shares(row.notionalValueMicros)}</td></>}<td className={parseIntegerText(row.gainMicros) < 0n ? "activity-leg-loss" : parseIntegerText(row.gainMicros) > 0n ? "activity-leg-win" : "activity-leg-push"}>{shares(row.gainMicros)}</td><td>{shares(row.riskedMicros)}</td></tr>)}</tbody></table></div></section>;
}

export function StandingsPage() {
  const { slug = "" } = useParams();
  // Keying the body by slug keeps profile links from ever pairing one pool's rows with another pool's route.
  return <StandingsPageBody key={slug} slug={slug}/>;
}

function StandingsPageBody({ slug }: { slug: string }) {
  const [data, setData] = useState<import("../../contracts/http").ReadStandings>();
  const [view, setView] = useState<import("../../contracts/http").ReadPoolView>();
  const [error, setError] = useState("");
  const [selectedWeek, setSelectedWeek] = useState(ALL_WEEKS_VALUE);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    void Promise.all([api.standings(slug), api.poolView(slug)]).then(([standings, poolView]) => { setData(standings); setView(poolView); }).catch((reason) => setError(errorMessage(reason)));
  }, [slug]);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  if (error) return <Layout><h1>Standings</h1><p ref={errorRef} tabIndex={-1} role="alert" className="error-summary">{error} <Link to={`/p/${slug}/overview`}>Return to the pool home</Link>.</p></Layout>;
  if (!data || !view) return <Layout><p role="status">Loading standings…</p></Layout>;

  if (completedSeason(view)) return <Layout><h1>Standings</h1><SeasonPicker slug={slug} view={view}/><Offseason slug={slug} view={view} data={data}/><Link to={`/p/${slug}/overview`}>Pool home</Link></Layout>;
  if (data.closedSeasonId) return <Layout><p role="alert">Season changed. Refresh to see the latest standings.</p></Layout>;
  const shareValue = view.activeSeason ? formatCurrentShareValue(view.activeSeason.floatMicros, view.activeSeason.notionalValueMicros) : "$0.000";
  const noIssuedShares = !view.activeSeason || parseIntegerText(view.activeSeason.floatMicros) === 0n;
  const week = data.weeklyChanges.some((period) => period.weekStart === selectedWeek) ? selectedWeek : undefined;
  const displayedStandings = standingsForWeek(data.standings, data.weeklyChanges, week);
  return <Layout><div className="standings-page"><h1>Standings</h1><SeasonPicker slug={slug} view={view}/><p className="pool-context">Current share value: <strong>{shareValue}</strong>{noIssuedShares && <> · No shares issued yet; first order price is $1.00 per share.</>}</p>
    {data.standings.length ? <><label>Week <select value={week ?? ALL_WEEKS_VALUE} onChange={(event) => setSelectedWeek(event.target.value)}><option value={ALL_WEEKS_VALUE}>All weeks</option>{data.weeklyChanges.map((period) => <option key={period.weekStart} value={period.weekStart}>{weekNumberLabel(period.weekStart)}</option>)}</select></label><StandingsTable standings={displayedStandings} weekly={week !== undefined} memberProfilePath={(userId) => `/p/${slug}/member/${userId}`} /></> : <p className="state-notice">No active season standings yet. The commissioner can open a season before holdings appear.</p>}
    <Link to={`/p/${slug}/overview`}>Pool home</Link>
  </div></Layout>;
}
