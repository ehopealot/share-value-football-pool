import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { ReadPoolView, ReadStandings } from "../../contracts/http";
import { formatMicros, parseIntegerText } from "../../domain/fixed-point";
import { api, errorMessage } from "../api";
import { formatCurrentShareValue } from "../share-value";

export function completedSeason<T>(view: { activeSeason: unknown; latestClosedSeason: T | null }) {
  return view.activeSeason ? null : view.latestClosedSeason;
}

type Props = { slug: string; view: ReadPoolView };
export function SeasonPicker({ slug, view, selected = "" }: Props & { selected?: string }) {
  const navigate = useNavigate();
  const seasons = view.closedSeasons ?? (view.latestClosedSeason ? [view.latestClosedSeason] : []);
  if (!seasons.length) return null;
  return <label>Season <select value={selected} onChange={event => {
    const id = event.target.value;
    navigate(id ? `/p/${slug}/history/${encodeURIComponent(id)}` : `/p/${slug}/overview`);
  }}>
    <option value="">{view.activeSeason ? `${view.activeSeason.label} (active)` : "Pool overview"}</option>
    {seasons.map(season => <option key={season.id} value={season.id}>{season.label} (final)</option>)}
  </select></label>;
}

const amount = (value: string) => formatMicros(parseIntegerText(value), 2);
export function FinalResults({ label, price, standings }: { label: string; price: string; standings: ReadStandings["standings"] }) {
  const winner = standings.find(row => row.rank === 1 && BigInt(row.totalMicros) > 0n);
  return <section className="table-ribbon-section">
    <h2 className="table-ribbon">Season complete · {label}</h2>
    <p className="state-notice">{winner && <>Winner: <strong>{winner.displayName}</strong> · </>}Final share price: <strong>{price}</strong></p>
    <h2>Final standings</h2>{standings.length ? <div className="table-scroll" tabIndex={0}><table><caption>Final rank by share holdings</caption><thead><tr><th>Rank</th><th>Member</th><th>Total shares</th><th>Holding value</th><th>Gain</th><th>Risked</th></tr></thead><tbody>{standings.map((standing) => <tr key={standing.userId}><td>{standing.rank}</td><td>{standing.displayName}</td><td>{amount(standing.totalMicros)}</td><td>{amount(standing.notionalValueMicros)}</td><td>{amount(standing.gainMicros)}</td><td>{amount(standing.riskedMicros)}</td></tr>)}</tbody></table></div> : <p className="state-notice">No final standings were recorded.</p>}
  </section>;
}

export function Offseason({ slug, view, data }: Props & { data?: ReadStandings }) {
  const [results, setResults] = useState(data);
  const [error, setError] = useState("");
  useEffect(() => {
    if (data) return;
    let current = true;
    void api.standings(slug).then(value => { if (current) setResults(value); }).catch(reason => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [slug, data]);
  const season = completedSeason(view);
  if (!season) return null;
  return <>
    {error ? <p role="alert">{error}</p> : !results ? <p role="status">Loading final standings…</p> : results.closedSeasonId !== season.id ? <p role="alert">Season changed. Refresh to see the latest standings.</p> :
      <FinalResults label={season.label} price={season.floatMicros === "0" ? "$1.000" : formatCurrentShareValue(season.floatMicros, season.notionalValueMicros)} standings={results.standings}/>}
    <p><Link to={`/p/${slug}/history/${encodeURIComponent(season.id)}`}>View full season archive</Link></p>
  </>;
}
