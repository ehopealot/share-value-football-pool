import { useCallback, useState } from "react";
import { Link, useParams } from "react-router";
import { SURVIVOR_RULESET_ID } from "../../domain/survivor";
import type { ReadSurvivorSeason } from "../../contracts/survivor";
import { api, survivorErrorMessage, survivorSeasonEndpoint } from "../api";
import { ErrorSummary, StateNotice } from "../components/Status";
import { latestSurvivorSeason, survivorActionLabel, survivorGradeLabel, survivorHoldLabel, survivorLocalTime, survivorRestorationPolicy, survivorResultLabel, survivorWeekHref, useSurvivorRead, type SurvivorPoolProps } from "../survivor";

export function SurvivorCommissionerNav({ slug }: { slug: string }) {
  return <nav className="pool-nav" aria-label="Commissioner navigation"><Link to={`/p/${slug}/admin/season`}>Season</Link><Link to={`/p/${slug}/admin/members`}>Members</Link><Link to={`/p/${slug}/admin/corrections`}>Results and holds</Link><Link to={`/p/${slug}/admin/settings`}>Settings</Link></nav>;
}

export function SurvivorStandingsTable({ data }: { data: ReadSurvivorSeason }) {
  return <section className="table-ribbon-section" aria-labelledby="survivor-standings"><h2 className="table-ribbon" id="survivor-standings">{data.state === "closed" ? "Final standings" : "Survivor standings"}</h2>
    {data.standings.length ? <div className="table-scroll" tabIndex={0} role="region" aria-labelledby="survivor-standings"><table aria-labelledby="survivor-standings">
      <thead><tr><th scope="col">Member</th><th scope="col">Status</th><th scope="col">Elimination</th>{data.state === "closed" && <th scope="col">Rank</th>}</tr></thead>
      <tbody>{data.standings.map(row => <tr key={row.memberId}><th scope="row">{row.displayName}</th><td>{row.status === "winner" ? "Winner" : row.status === "alive" ? "Alive" : "Eliminated"}</td><td>{row.elimination && row.eliminatedWeek ? `Week ${row.eliminatedWeek} · ${survivorGradeLabel[row.elimination]}` : "—"}</td>{data.state === "closed" && <td>{row.rank ?? "—"}</td>}</tr>)}</tbody>
    </table></div> : <p className="state-notice">{data.rosterFrozenAt ? "No entries were recorded." : "The standings begin when the Week 1 roster freezes."}</p>}
  </section>;
}

export function SurvivorWeekNavigation({ slug, data, selected }: { slug: string; data: ReadSurvivorSeason; selected?: number }) {
  const weeks = data.weeks.filter(week => data.state !== "closed" || week.openedAt !== null);
  if (!weeks.length) return null;
  return <nav className="pool-nav survivor-weeks" aria-label="Survivor weeks">{weeks.map(week => <Link key={week.week}
    aria-current={week.week === selected ? "page" : undefined} to={survivorWeekHref(slug, data.seasonId, week.week)}>Week {week.week}</Link>)}</nav>;
}

export function SurvivorHoldNotices({ data, slug, commissioner }: { data: ReadSurvivorSeason; slug: string; commissioner: boolean }) {
  const open = data.holds.filter(hold => !hold.resolvedAt);
  if (!open.length) return null;
  return <StateNotice title="Season on hold"><p>New picks are paused. A hold does not erase saved picks or reopen locked games.</p><ul>{open.map(hold => <li key={hold.id}>Week {hold.week}: {survivorHoldLabel[hold.kind]}</li>)}</ul>
    {open.some(hold => hold.kind === "schedule_restoration") && <p>{survivorRestorationPolicy}</p>}
    {commissioner && <Link to={`/p/${slug}/admin/corrections`}>Review results and holds</Link>}</StateNotice>;
}

type SurvivorSeason = NonNullable<ReturnType<typeof latestSurvivorSeason>>;
function SeasonView({ slug, view, refreshPool, season, archive }: SurvivorPoolProps & { season: SurvivorSeason; archive?: boolean }) {
  const load = useCallback(() => api.survivorSeason(slug, season.id), [slug, season.id, view.commandVersion]);
  const { data, error, loading, refresh } = useSurvivorRead(load);
  if (error) return <><ErrorSummary message={survivorErrorMessage(error)}/><button type="button" onClick={() => { refresh(); refreshPool(); }}>Retry season</button></>;
  if (!data) return <p role="status">Loading Survivor standings…</p>;
  const commissioner = view.currentMember.role === "commissioner";
  const closed = data.state === "closed";
  return <>
    <p>{season.label} · {season.nflSeasonYear} NFL regular season · {closed ? "Closed" : data.currentWeek ? `Week ${data.currentWeek}` : "Awaiting Week 1"}</p>
    <p><strong>{data.activeCount}</strong> {closed ? "still alive at close" : "still alive"} of {data.standings.length} {data.standings.length === 1 ? "entry" : "entries"}.
      {data.rosterFrozenAt ? <> Roster frozen <time dateTime={data.rosterFrozenAt}>{survivorLocalTime(data.rosterFrozenAt)}</time>.</> : " The roster freezes at the first Week 1 kickoff."}</p>
    {closed && !archive && <p><Link to={`/p/${slug}/history/${encodeURIComponent(season.id)}`}>View archive</Link></p>}
    {!closed && data.currentWeek !== null && <p><Link className="primary-action" to={survivorWeekHref(slug, season.id, data.currentWeek)}>View Week {data.currentWeek} picks</Link></p>}
    <SurvivorHoldNotices data={data} slug={slug} commissioner={commissioner && season.id === latestSurvivorSeason(view)?.id}/>
    <SurvivorStandingsTable data={data}/>
    <section className="table-ribbon-section"><h2 className="table-ribbon">Picks by week</h2><SurvivorWeekNavigation slug={slug} data={data}/></section>
    {archive && <>
      <p>Ruleset: <Link to={`/p/${slug}/rules`}>{season.rulesetVersion}</Link>. {closed && <a href={`${survivorSeasonEndpoint(slug, season.id)}/export`}>View season audit export (JSON)</a>}</p>
      <SurvivorResolutionHistory data={data} members={view.members}/>
    </>}
    <button type="button" disabled={loading} onClick={() => { refresh(); if (!archive) refreshPool(); }}>Refresh standings</button>
  </>;
}

export function SurvivorResolutionHistory({ data, members }: { data: ReadSurvivorSeason; members: SurvivorPoolProps["view"]["members"] }) {
  const resolved = data.holds.filter(hold => hold.resolvedAt !== null);
  if (!resolved.length) return null;
  return <section className="table-ribbon-section" aria-labelledby="survivor-audit"><h2 className="table-ribbon" id="survivor-audit">Resolution history</h2>
    <div className="table-scroll" role="region" tabIndex={0} aria-labelledby="survivor-audit"><table>
      <thead><tr><th scope="col">Week</th><th scope="col">Action</th><th scope="col">Commissioner</th><th scope="col">Reason</th><th scope="col">Recorded</th></tr></thead>
      <tbody>{resolved.map(hold => <tr key={hold.id}><th scope="row">Week {hold.week}</th><td>{hold.kind === "schedule_restoration" && hold.disposition === "apply_correction" ? "Restored game" : hold.kind === "schedule_restoration" && hold.disposition === "keep_result" ? "Kept settled result" : survivorActionLabel[hold.disposition as keyof typeof survivorActionLabel] ?? hold.disposition ?? survivorHoldLabel[hold.kind]}
        {hold.scheduleRevision && <><br/>Reviewed schedule revision {hold.scheduleRevision}</>}
        {hold.proposedResult && <><br/>{survivorResultLabel(hold.proposedResult.result)}</>}</td><td>{members.find(row => row.memberId === hold.actorId)?.displayName ?? hold.actorId ?? "—"}</td><td>{hold.reason ?? "—"}</td><td>{hold.resolvedAt && <time dateTime={hold.resolvedAt}>{survivorLocalTime(hold.resolvedAt)}</time>}</td></tr>)}</tbody>
    </table></div>
  </section>;
}

function ArchiveLinks({ slug, view }: SurvivorPoolProps) {
  return view.closedSeasons.length > 0 && <section className="table-ribbon-section"><h2 className="table-ribbon">Season archives</h2><ul>{view.closedSeasons.map(season => <li key={season.id}><Link to={`/p/${slug}/history/${encodeURIComponent(season.id)}`}>{season.label} · {season.nflSeasonYear}</Link></li>)}</ul></section>;
}

export function SurvivorOverviewPage(props: SurvivorPoolProps) {
  const { slug, view } = props;
  const season = latestSurvivorSeason(view);
  return <><h1>{view.pool.name}</h1><p className="pool-context">NFL Survivor</p>
    {view.currentMember.role === "commissioner" && <SurvivorCommissionerNav slug={slug}/>}
    {view.nextDraftSeason && <p>Draft: {view.nextDraftSeason.label} ({view.nextDraftSeason.nflSeasonYear}).</p>}
    {season ? <SeasonView key={season.id} {...props} season={season}/> : <StateNotice title="No Survivor season is open"><p>{view.currentMember.role === "commissioner" ? "Create and open a season before the first Week 1 kickoff." : "Weekly picks will appear once the commissioner opens the season."}</p></StateNotice>}
    <ArchiveLinks {...props}/>
    <SurvivorNickname key={view.currentMember.memberId} {...props}/>
  </>;
}

function SurvivorNickname({ slug, view, refreshPool }: SurvivorPoolProps) {
  const [nickname, setNickname] = useState(view.members.find(member => member.memberId === view.currentMember.memberId)?.displayName ?? "");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  return <section className="pool-nickname" aria-labelledby="survivor-nickname-heading"><h2 id="survivor-nickname-heading">Pool nickname</h2>
    <form aria-busy={pending} onSubmit={async event => {
      event.preventDefault(); if (!nickname.trim() || pending) return;
      setPending(true); setNotice(""); setError("");
      try { await api.updateNickname(slug, nickname.trim(), crypto.randomUUID()); setNotice("Pool nickname saved."); refreshPool(); }
      catch (error) { setError(survivorErrorMessage(error)); }
      finally { setPending(false); }
    }}><label>Nickname <input required value={nickname} maxLength={100} disabled={pending} onChange={event => setNickname(event.target.value)}/></label>
      <button className="primary-action" disabled={pending || !nickname.trim()}>Save nickname</button></form>
    {notice && <p role="status">{notice}</p>}<ErrorSummary message={error}/>
  </section>;
}

export function SurvivorStandingsPage(props: SurvivorPoolProps) {
  const season = latestSurvivorSeason(props.view);
  return <><h1>Standings</h1>{season ? <SeasonView key={season.id} {...props} season={season}/> : <p className="state-notice">No Survivor season has opened.</p>}<ArchiveLinks {...props}/></>;
}

export function SurvivorHistoryPage(props: SurvivorPoolProps) {
  const { season: seasonId } = useParams();
  const season = props.view.closedSeasons.find(item => item.id === seasonId);
  if (!season) return <><h1>Archived season</h1><ErrorSummary message="This closed Survivor season is not available."/><ArchiveLinks {...props}/></>;
  return <><h1>Archived season: {season.label}</h1><SeasonView key={season.id} {...props} season={season} archive/><ArchiveLinks {...props}/></>;
}

export function SurvivorRulesPage({ view }: SurvivorPoolProps) {
  const season = latestSurvivorSeason(view) ?? view.nextDraftSeason;
  return <><h1>Pool rules</h1><p>NFL Survivor · {season?.rulesetVersion ?? SURVIVOR_RULESET_ID}{season && ` · ${season.label}`}</p>
    <section className="table-ribbon-section"><h2 className="table-ribbon">Weekly picks</h2><ul>
      <li>Pick one team to win outright in each NFL regular-season week. Spreads and odds do not count. You may not reuse a team that advanced you this season.</li>
      <li>One entry per active member, including the commissioner. The roster freezes at the first Week 1 kickoff; later joins have no entry that season.</li>
      <li>You can change your pick to another available team until your saved game locks. Other members, including the commissioner, cannot see it before kickoff. Times are shown locally and in Pacific Time when they differ.</li>
      <li>A win advances. A loss, tie, or failing to pick by the last eligible kickoff eliminates you. Eliminated members can still follow the pool.</li>
    </ul></section>
    <section className="table-ribbon-section"><h2 className="table-ribbon">Winners and exceptions</h2><ul>
      <li>The full slate must resolve before there is a winner. The last survivor wins; if all remaining players go out together, they share first. Survivors still alive after Week 18 share first.</li>
      <li>Replace a pick if the game is canceled before lock. A confirmed void after lock advances you without using the team. Postponed games stay in their original week and do not reopen a reached lock.</li>
      <li>Delayed or disputed results can pause new picks. The commissioner records the reason for any resolution. A missing result is not a loss or a void.</li>
    </ul></section>
    {view.pool.commissionerRules !== null && <section className="table-ribbon-section commissioner-rules-section"><h2 className="table-ribbon">Commissioner rules</h2><p className="commissioner-rules-text">{view.pool.commissionerRules}</p></section>}
  </>;
}
