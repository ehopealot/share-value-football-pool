import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import type { ReadSurvivorWeek } from "../../contracts/survivor";
import { nflTeamName } from "../../odds/nfl-schedule";
import { useFrozenAdminCommand } from "../admin-command";
import { api, ApiError, survivorCommandRecovery, survivorErrorMessage, type SurvivorPickRequest } from "../api";
import { ErrorSummary, StateNotice } from "../components/Status";
import { latestSurvivorSeason, parseSurvivorWeek, survivorGradeLabel, survivorLocalTime, survivorMatchup, survivorPacificTime, survivorResultLabel, survivorTeamLabel, useSurvivorRead, type SurvivorGame, type SurvivorPoolProps } from "../survivor";
import { SurvivorHoldNotices, SurvivorWeekNavigation } from "./SurvivorSeasonPage";

type Choice = Pick<SurvivorPickRequest, "gameId" | "teamId">;

function ContestTime({ at }: { at: string }) {
  const local = survivorLocalTime(at);
  const pacific = survivorPacificTime(at);
  return <time dateTime={at}>{local}{local !== pacific && <small className="survivor-pacific-time">{pacific} (contest)</small>}</time>;
}

const matchupStatus = (game: SurvivorGame, asOf: string) => {
  if (game.result) return survivorResultLabel(game.result.result);
  if (game.status === "postponed") return "Postponed";
  if (game.status === "cancelled") return "Canceled";
  if (game.status === "no_contest") return "No contest";
  if (game.lockAt && game.lockAt <= asOf) return "Locked · awaiting result";
  return game.available ? "Available" : "Not open";
};

export function SurvivorMatchups({ data, choice, disabled = false, onSelect }: { data: ReadSurvivorWeek; choice?: Choice; disabled?: boolean; onSelect: (choice: Choice) => void }) {
  return <section className="table-ribbon-section" aria-labelledby="survivor-matchups"><h2 className="table-ribbon" id="survivor-matchups">Week {data.slate.week} matchups</h2>
    {!data.slate.games.length ? <p className="state-notice">The reviewed slate is not available.</p> : <div className="table-scroll" tabIndex={0} role="region" aria-labelledby="survivor-matchups"><table className="survivor-matchups">
      <thead><tr><th scope="col">Matchup</th><th scope="col">Kickoff</th><th scope="col">Status</th>{data.viewer.canSubmit && <th scope="col">Pick to win</th>}</tr></thead>
      <tbody>{data.slate.games.map(game => <tr key={game.gameId}><th scope="row">{survivorMatchup(game)}</th>
        <td>{game.kickoff ? <ContestTime at={game.kickoff}/> : "To be determined"}{game.lockAt && game.lockAt !== game.kickoff && <span className="survivor-pacific-time">Lock: <ContestTime at={game.lockAt}/></span>}</td>
        <td>{matchupStatus(game, data.asOf)}</td>
        {data.viewer.canSubmit && <td className="survivor-choice-column">{([game.awayTeamId, game.homeTeamId] as const).map(teamId => {
          const used = data.viewer.usedTeamIds.includes(teamId);
          const team = survivorTeamLabel(game, teamId);
          return <label className="survivor-team-choice" key={teamId}><input type="radio" name="survivor-team" aria-label={`Pick ${team}${used ? " (used)" : ""}`} checked={choice?.gameId === game.gameId && choice.teamId === teamId}
            disabled={disabled || !game.available || used} onChange={() => onSelect({ gameId: game.gameId, teamId })}/>{team}{used ? " (used)" : ""}</label>;
        })}</td>}
      </tr>)}</tbody>
    </table></div>}
  </section>;
}

export function SurvivorRevealedPicks({ data }: { data: ReadSurvivorWeek }) {
  const names = new Map(data.standings.map(row => [row.memberId, row.displayName]));
  const games = new Map(data.slate.games.map(game => [game.gameId, game]));
  return <section className="table-ribbon-section" aria-labelledby="survivor-revealed-picks"><h2 className="table-ribbon" id="survivor-revealed-picks">Revealed picks</h2>
    {data.slate.picks.length || data.slate.withoutPick.length ? <div className="table-scroll" tabIndex={0} role="region" aria-labelledby="survivor-revealed-picks"><table aria-labelledby="survivor-revealed-picks">
      <thead><tr><th scope="col">Member</th><th scope="col">Pick</th><th scope="col">Result</th></tr></thead>
      <tbody>{data.slate.picks.map(pick => <tr key={`${pick.memberId}:${pick.gameId}`}><th scope="row">{names.get(pick.memberId) ?? "Pool member"}</th><td>{survivorTeamLabel(games.get(pick.gameId), pick.teamId)}</td><td>{pick.grade ? survivorGradeLabel[pick.grade] : "Pending"}</td></tr>)}
      {data.slate.withoutPick.map(pick => <tr key={`${pick.memberId}:no-pick`}><th scope="row">{names.get(pick.memberId) ?? "Pool member"}</th><td>—</td><td>{survivorGradeLabel[pick.grade]}</td></tr>)}</tbody>
    </table></div> : <p className="state-notice">No picks have been revealed for this week.</p>}
    <p>Only picks revealed by the server appear here. A game may have locked while its reveal is still processing.</p>
  </section>;
}

export function WeeklyPicksPage(props: SurvivorPoolProps) {
  const { season: seasonId, week: weekParam } = useParams();
  const { slug, view } = props;
  const season = seasonId === undefined ? latestSurvivorSeason(view) : view.activeSeason?.id === seasonId ? view.activeSeason : view.closedSeasons.find(season => season.id === seasonId);
  const week = parseSurvivorWeek(weekParam);
  if (!season || (weekParam !== undefined && week === undefined)) return <><h1>Weekly picks</h1><StateNotice title="No slate available"><p>{seasonId !== undefined ? "This Survivor season or week is not available." : "The commissioner must open a Survivor season before picks are available."}</p><Link to={`/p/${slug}/overview`}>Pool home</Link></StateNotice></>;
  return <WeeklyPicksSeason key={`${season.id}:${week ?? "current"}`} {...props} seasonId={season.id} label={season.label} week={week}/>;
}

function WeeklyPicksSeason({ slug, view, refreshPool, seasonId, label, week }: SurvivorPoolProps & { seasonId: string; label: string; week?: number }) {
  const load = useCallback(async () => {
    const selected = week ?? (await api.survivorSeason(slug, seasonId)).currentWeek;
    return selected === null ? null : api.survivorWeek(slug, seasonId, selected);
  }, [slug, seasonId, week]);
  const { data, error, loading, refresh } = useSurvivorRead(load);
  useEffect(() => {
    if (!data?.slate.nextLockAt || loading) return;
    // Use the interval between authoritative timestamps, not the browser's wall clock.
    const delay = Date.parse(data.slate.nextLockAt) - Date.parse(data.asOf);
    if (delay <= 0 || delay > 2_147_483_647) return;
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  }, [data, loading, refresh]);
  if (error) return <><h1>Weekly picks</h1><ErrorSummary message={survivorErrorMessage(error)}/><button onClick={() => { refresh(); refreshPool(); }}>Retry weekly picks</button><p><Link to={`/p/${slug}/standings`}>Standings and weeks</Link></p></>;
  if (data === undefined) return <p role="status">Loading weekly picks…</p>;
  if (data === null) return <><h1>Weekly picks</h1><p>No week has opened.</p><button onClick={refresh}>Refresh weekly picks</button></>;
  return <WeeklyPicksContent key={data.slate.week} data={data} label={label} slug={slug} memberId={view.currentMember.memberId}
    commissioner={view.currentMember.role === "commissioner" && latestSurvivorSeason(view)?.id === seasonId} loading={loading} refresh={refresh}/>;
}

function WeeklyPicksContent({ data, label, slug, memberId, commissioner, loading, refresh }: { data: ReadSurvivorWeek; label: string; slug: string; memberId: string; commissioner: boolean; loading: boolean; refresh: () => void }) {
  const { viewer, slate, seasonId } = data;
  const [selection, setSelection] = useState<{ choice: Choice; revision: number }>();
  const [review, setReview] = useState<SurvivorPickRequest>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(false);
  const command = useFrozenAdminCommand<SurvivorPickRequest>();
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (review) reviewHeading.current?.focus(); }, [review]);
  const revision = viewer.pick?.revision ?? 0;
  const choice = selection?.revision === revision ? selection.choice : undefined;
  const selected = slate.games.find(game => game.gameId === choice?.gameId);
  const savedGame = slate.games.find(game => game.gameId === viewer.pick?.gameId);
  const ownStanding = data.standings.find(entry => entry.memberId === memberId);
  const onHold = data.holds.some(hold => !hold.resolvedAt);
  const unavailable = data.state === "closed" ? "This season is closed." : onHold ? "Picks are paused until the hold is resolved." : slate.settledAt ? "This week is settled." : !slate.openedAt ? "This week is not open yet." : !viewer.eligible ? "You do not have an entry this season." : ownStanding?.status === "eliminated" ? "You have been eliminated. You can still follow the pool." : viewer.pick && !viewer.pick.editable ? "Your saved pick is locked." : !viewer.canSubmit ? "No eligible teams are available to pick." : "";
  const reviewCurrent = !!review && review.expectedRevision === revision && viewer.canSubmit && slate.games.some(game => game.gameId === review.gameId && game.available) && !viewer.usedTeamIds.includes(review.teamId);
  const reviewTeam = review && survivorTeamLabel(slate.games.find(game => game.gameId === review.gameId), review.teamId);
  const clearReview = () => { command.retire(); setReview(undefined); setSelection(undefined); setRetry(false); };
  const confirm = async () => {
    if (!review || command.pending || (!retry && (!reviewCurrent || loading))) return;
    setError(""); setNotice("");
    try {
      await command.run(review.idempotencyKey, () => review, body => api.saveSurvivorPick(slug, seasonId, slate.week, body));
      clearReview(); setNotice(`Pick saved: ${reviewTeam}.`); refresh();
    } catch (error) {
      const recovery = survivorCommandRecovery(error instanceof ApiError ? error : undefined);
      if (recovery === "retry") { setRetry(true); setError("We couldn’t confirm the save. Retry the same pick to check its outcome."); }
      else { clearReview(); setError(survivorErrorMessage(error)); if (recovery === "refresh") refresh(); }
    }
  };
  return <div className="survivor-weekly-picks"><h1>Week {slate.week} picks</h1><p className="pool-context">{label} · NFL Survivor</p>
    <SurvivorWeekNavigation slug={slug} data={data} selected={slate.week}/>
    <SurvivorHoldNotices data={data} slug={slug} commissioner={commissioner}/>
    <section className="table-ribbon-section"><h2 className="table-ribbon">Your pick</h2>
      {viewer.pick ? <p><strong>{survivorTeamLabel(savedGame, viewer.pick.teamId)}</strong>{viewer.pick.needsReplacement ? " · Replacement needed (game canceled before lock)" : viewer.pick.grade ? ` · ${survivorGradeLabel[viewer.pick.grade]}` : viewer.pick.editable ? " · Saved" : " · Locked"}.</p> : <p>No saved pick for this week.</p>}
      <p>Used teams: {viewer.usedTeamIds.length ? viewer.usedTeamIds.map(nflTeamName).join(", ") : "None"}.</p>
      {viewer.canSubmit && <p>Choose one team to win outright. Your saved game locks at its cutoff; no pick by the last eligible kickoff means elimination.</p>}
      {unavailable && <p className="state-notice">{unavailable}</p>}
      {slate.nextLockAt && <p>Next kickoff lock: <ContestTime at={slate.nextLockAt}/> · Contest time zone: Pacific Time.</p>}
    </section>
    <div role="status">{notice || (!review && selection && !choice ? "Your saved pick changed. Choose a team again." : "")}</div><ErrorSummary message={error}/>
    {review && <section className="state-notice" aria-labelledby="survivor-confirm-pick"><h2 id="survivor-confirm-pick" tabIndex={-1} ref={reviewHeading}>Confirm pick</h2>
      <p>Pick {reviewTeam} to win Week {slate.week}? This replaces any saved pick for the week.</p>
      {!reviewCurrent && !retry && <p>This selection is no longer available. Go back and review the slate.</p>}
      <div className="confirmation-actions"><button type="button" className="primary-action" disabled={command.pending || (!retry && (loading || !reviewCurrent))} onClick={() => void confirm()}>{command.pending ? "Saving pick…" : retry ? "Retry same pick" : "Confirm pick"}</button>
        <button type="button" disabled={command.pending} onClick={() => { clearReview(); setError(""); if (retry) refresh(); }}>{retry ? "Check latest pick" : "Go back"}</button></div>
    </section>}
    <form aria-label="Choose a Survivor pick" onSubmit={event => {
      event.preventDefault();
      if (!choice || !selected?.available || !viewer.canSubmit || viewer.usedTeamIds.includes(choice.teamId) || loading || review) return;
      setError(""); setNotice(""); setReview({ ...choice, expectedRevision: revision, idempotencyKey: crypto.randomUUID() });
    }}>
      <SurvivorMatchups data={data} choice={choice} disabled={loading || Boolean(review)} onSelect={item => { setSelection({ choice: item, revision }); setError(""); setNotice(""); }}/>
      {viewer.canSubmit && !review && <button className="primary-action" disabled={loading || !selected?.available || !choice || viewer.usedTeamIds.includes(choice.teamId)}>Save pick</button>}
    </form>
    <SurvivorRevealedPicks data={data}/>
    <div className="confirmation-actions"><button type="button" disabled={loading || command.pending} onClick={() => { clearReview(); setError(""); refresh(); }}>Refresh weekly picks</button><Link to={`/p/${slug}/standings`}>Standings</Link>{data.state === "closed" && <Link to={`/p/${slug}/history/${encodeURIComponent(seasonId)}`}>Season archive</Link>}</div>
  </div>;
}
