import { useCallback, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ReadSurvivorSeason } from "../../contracts/survivor";
import { useFrozenAdminCommand } from "../admin-command";
import { api, ApiError, survivorCommandRecovery, survivorErrorMessage, type SurvivorResolutionRequest } from "../api";
import { ErrorSummary, StateNotice } from "../components/Status";
import { latestSurvivorSeason, parseSurvivorWeek, survivorActionLabel, survivorHoldLabel, survivorLocalTime, survivorMatchup, survivorRestorationPolicy, survivorResultLabel, useSurvivorRead, type SurvivorHold, type SurvivorPoolProps } from "../survivor";
import { SurvivorCommissionerNav, SurvivorResolutionHistory } from "./SurvivorSeasonPage";

export function SurvivorAdminSeasonPage(props: SurvivorPoolProps) {
  const { slug, view, refreshPool } = props;
  const [label, setLabel] = useState("");
  const [year, setYear] = useState("");
  const [abandonment, setAbandonment] = useState({ draftId: "", reason: "" });
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const command = useFrozenAdminCommand<Record<string, unknown>>();
  if (view.currentMember.role !== "commissioner") return <><h1>Season administration</h1><ErrorSummary message="Only the commissioner can manage Survivor seasons."/></>;
  const draft = view.nextDraftSeason;
  const abandonReason = draft?.id === abandonment.draftId ? abandonment.reason : "";
  const latest = view.closedSeasons[0];
  const open = view.activeSeason;
  const run = async (identity: string, path: string, body: () => Record<string, unknown>, success: string) => {
    if (command.pending) return;
    setError(""); setNotice("");
    try {
      await command.run(identity, () => ({ ...body(), idempotencyKey: crypto.randomUUID() }), request => api.command(slug, path, request));
      setNotice(success); refreshPool();
    } catch (error) {
      if (survivorCommandRecovery(error instanceof ApiError ? error : undefined) === "retry") {
        setError("We couldn’t confirm this change. Submit the same action again to check its outcome.");
      } else { command.retire(); setError(survivorErrorMessage(error)); if (error instanceof ApiError && survivorCommandRecovery(error) === "refresh") refreshPool(); }
    }
  };
  const edit = () => { command.retire(); setNotice(""); setError(""); };
  const minimumYear = latest ? latest.nflSeasonYear + 1 : 1920;
  return <><h1>Season administration</h1><p className="pool-context">NFL Survivor</p><SurvivorCommissionerNav slug={slug}/>
    {notice && <p role="status">{notice}</p>}<ErrorSummary message={error}/>
    {open && <p>Active season: <strong>{open.label}</strong> ({open.nflSeasonYear}). Survivor seasons close automatically after the deciding week resolves.</p>}
    {latest && <p>Latest closed season: <Link to={`/p/${slug}/history/${encodeURIComponent(latest.id)}`}>{latest.label}</Link>.</p>}
    {draft && <section className="table-ribbon-section"><h2 className="table-ribbon">Draft season</h2>
      <p>{draft.label} · {draft.nflSeasonYear} NFL regular season · {draft.rulesetVersion}.</p>
      {open ? <p>This draft cannot open while another season is active.</p> : <>
        <p>Open before the first Week 1 kickoff. The reviewed Week 1 slate must be available. Opening the next season freezes the previous archive.</p>
        <button type="button" className="primary-action" disabled={command.pending} onClick={() => void run(`open:${draft.id}`, `/admin/seasons/${encodeURIComponent(draft.id)}/open`, () => ({}), "Season opened. Week 1 picks are available.")}>Open season</button>
      </>}
      <h3>Abandon this draft</h3>
      <p>Remove this unopened draft if the year is wrong or Week 1 has already started. Active and archived seasons won’t change.</p>
      <form aria-busy={command.pending} onSubmit={event => {
        event.preventDefault();
        if (!abandonReason.trim()) return;
        void run(`abandon:${draft.id}`, `/admin/seasons/${encodeURIComponent(draft.id)}/abandon`, () => ({ reason: abandonReason.trim() }), "Draft abandoned. The decision was recorded in the pool audit.");
      }}>
        <p><label>Reason for abandoning<textarea required maxLength={500} value={abandonReason} disabled={command.pending} onChange={event => { edit(); setAbandonment({ draftId: draft.id, reason: event.target.value }); }}/></label></p>
        <button disabled={command.pending || !abandonReason.trim()}>Abandon draft</button>
      </form>
    </section>}
    {!open && !draft && <section className="table-ribbon-section"><h2 className="table-ribbon">Create draft season</h2><form onSubmit={event => {
      event.preventDefault();
      if (!label.trim() || !/^\d{4}$/.test(year) || Number(year) < minimumYear) return;
      void run("create-season", "/admin/seasons", () => ({ seasonId: crypto.randomUUID(), label: label.trim(), nflSeasonYear: Number(year) }), "Draft season created.");
    }} aria-busy={command.pending}>
      <p><label>Season label<input required maxLength={100} value={label} disabled={command.pending} onChange={event => { edit(); setLabel(event.target.value); }}/></label>
      <label>NFL season year<input required type="number" min={minimumYear} max={9999} step={1} value={year} disabled={command.pending} onChange={event => { edit(); setYear(event.target.value); }}/></label></p>
      <button className="primary-action" disabled={command.pending || !label.trim() || !year}>{command.pending ? "Creating draft…" : "Create season"}</button>
    </form></section>}
  </>;
}

type Resolution = SurvivorResolutionRequest["resolution"];
type ResolutionAction = Exclude<Resolution["action"], "record_result">;
export const survivorHoldActions = (hold: SurvivorHold): readonly ResolutionAction[] => hold.resolvedAt ? [] : (hold.kind === "correction_review" || hold.kind === "schedule_restoration") ? ["apply_correction", "keep_result"] : hold.kind === "delayed_results" ? ["acknowledge_delay"] : ["resume_week", "waive_misses"];

export function SurvivorCorrectionsPage(props: SurvivorPoolProps) {
  const { slug, view } = props;
  const season = latestSurvivorSeason(view);
  if (view.currentMember.role !== "commissioner") return <><h1>Results and holds</h1><ErrorSummary message="Only the commissioner can resolve Survivor holds or record official results."/></>;
  return <><h1>Results and holds</h1><SurvivorCommissionerNav slug={slug}/>
    {season ? <SurvivorCorrections key={season.id} {...props} seasonId={season.id} label={season.label}/> : <StateNotice title="No season to review"><p>Open a season before recording results or resolving holds.</p></StateNotice>}
  </>;
}

function SurvivorCorrections({ slug, view, refreshPool, seasonId, label }: SurvivorPoolProps & { seasonId: string; label: string }) {
  const [params, setParams] = useSearchParams();
  const load = useCallback(() => api.survivorSeason(slug, seasonId), [slug, seasonId]);
  const { data, error, loading, refresh } = useSurvivorRead(load);
  const [response, setResponse] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [retry, setRetry] = useState<SurvivorResolutionRequest>();
  const command = useFrozenAdminCommand<SurvivorResolutionRequest>();
  const resolve = async (resolution: Resolution, frozen?: SurvivorResolutionRequest) => {
    if (command.pending || (!frozen && (loading || retry))) return;
    const request = frozen ?? { idempotencyKey: crypto.randomUUID(), resolution };
    setResponse(""); setMutationError("");
    try {
      await command.run(request.idempotencyKey, () => request, body => api.resolveSurvivor(slug, seasonId, body));
      setRetry(undefined); setResponse("Resolution recorded in the audit history."); refresh();
    } catch (error) {
      const recovery = survivorCommandRecovery(error instanceof ApiError ? error : undefined);
      if (recovery === "retry") { setRetry(request); setMutationError("We couldn’t confirm the resolution. Retry the same command to check its outcome."); }
      else {
        setRetry(undefined); command.retire(); setMutationError(survivorErrorMessage(error));
        if (recovery === "refresh") {
          refresh();
          if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === "SURVIVOR_SEASON_IMMUTABLE")) refreshPool();
        }
      }
    }
  };
  if (error) return <><ErrorSummary message={survivorErrorMessage(error)}/><button onClick={() => { refresh(); refreshPool(); }}>Retry results and holds</button></>;
  if (!data) return <p role="status">Loading results and holds…</p>;
  const week = parseSurvivorWeek(params.get("week") ?? undefined) ?? data.currentWeek;
  const locked = command.pending || loading || retry !== undefined;
  const openHolds = data.holds.filter(hold => !hold.resolvedAt);
  const editVersion = `${data.commandVersion}:${response}`;
  return <div className="survivor-admin"><p>{label}{data.state === "closed" ? " · Closed season under review until the next season opens" : " · Active season"}</p>
    {response && <p role="status">{response}</p>}<ErrorSummary message={mutationError}/>
    {retry && <div className="confirmation-actions"><button type="button" disabled={command.pending} onClick={() => void resolve(retry.resolution, retry)}>Retry same resolution</button><button type="button" disabled={command.pending} onClick={() => { setRetry(undefined); setMutationError(""); command.retire(); refresh(); }}>Check latest evidence</button></div>}
    <section className="table-ribbon-section"><h2 className="table-ribbon">Open holds</h2>
      {!openHolds.length && <p>No holds require review.</p>}
      {openHolds.map(hold => <HoldResolutionForm key={`${hold.id}:${editVersion}`} hold={hold} data={data} disabled={locked}
        superseded={hold.gameId !== null && openHolds.some(other => other.kind === hold.kind && other.gameId === hold.gameId && other.id > hold.id)} resolve={resolve}/>)}
    </section>
    <section className="table-ribbon-section"><h2 className="table-ribbon">Record a result</h2><p>Use verified official evidence only. A result can advance, eliminate or reopen eligibility. Never enter a result just because the feed is missing it.</p>
      <label>Result week<select value={week ?? ""} disabled={locked} onChange={event => setParams({ week: event.target.value }, { replace: true })}>
        {data.weeks.filter(row => row.openedAt).map(row => <option key={row.week} value={row.week}>Week {row.week}</option>)}
      </select></label>
      {week !== null && data.weeks.some(row => row.week === week && row.openedAt) && <RecordResultForm key={`${week}:${editVersion}`} slug={slug} seasonId={seasonId} week={week} disabled={locked} resolve={resolve}/>}
    </section>
    <SurvivorResolutionHistory data={data} members={view.members}/>
    <button type="button" disabled={locked} onClick={() => { refresh(); refreshPool(); }}>Refresh results and holds</button>
  </div>;
}

const resultSource = { commissioner: "Commissioner", provider: "Provider", schedule: "Reviewed schedule" };
function ResultEvidence({ evidence }: { evidence: NonNullable<SurvivorHold["priorResult"]> }) {
  return <>{survivorResultLabel(evidence.result)} · {resultSource[evidence.source]} · <time dateTime={evidence.observedAt}>{survivorLocalTime(evidence.observedAt)}</time> · evidence #{evidence.id}</>;
}

function HoldResolutionForm({ hold, data, disabled, superseded, resolve }: { hold: SurvivorHold; data: ReadSurvivorSeason; disabled: boolean; superseded: boolean; resolve: (resolution: Resolution) => Promise<void> }) {
  const [action, setAction] = useState<ResolutionAction>();
  const [reason, setReason] = useState("");
  const actions = survivorHoldActions(hold);
  const priorSettled = data.weeks.some(week => week.week === hold.week - 1 && week.settledAt) && !data.holds.some(other => (other.kind === "correction_review" || other.kind === "schedule_restoration") && !other.resolvedAt);
  const cannotAcknowledge = hold.kind === "delayed_results" && !priorSettled;
  return <section className="survivor-hold" aria-labelledby={`survivor-hold-${hold.id}`}><h3 id={`survivor-hold-${hold.id}`}>Week {hold.week}: {survivorHoldLabel[hold.kind]}</h3>
    {hold.gameId && <p>Game ID: {hold.gameId}</p>}
    {hold.priorResult && <p>Current evidence: <ResultEvidence evidence={hold.priorResult}/></p>}
    {hold.proposedResult && <p>Proposed evidence: <ResultEvidence evidence={hold.proposedResult}/></p>}
    {hold.kind === "schedule_restoration" && <p>Reviewed schedule revision {hold.scheduleRevision}. {survivorRestorationPolicy}</p>}
    {superseded ? <p>Review the newer evidence for this game below.</p> : cannotAcknowledge ? <p>Resolve the prior week’s results and any pending corrections first.</p> : <form onSubmit={event => {
      event.preventDefault(); if (action && reason.trim()) void resolve({ action, holdId: hold.id, reason: reason.trim() });
    }}>
      {hold.kind === "delayed_results" && <p>Acknowledging the delay reopens only future eligible games.</p>}
      {hold.kind === "no_eligible_games" && <p>Resume if reviewed future games are available. Otherwise, once the roster is frozen, record a waiver. If a game was canceled after the last chance to replace it, only the displaced picks are excused.</p>}
      <label>Resolution<select required value={action ?? ""} disabled={disabled} onChange={event => setAction(actions.find(action => action === event.target.value))}>
        <option value="">Choose an action</option>{actions.map(action => <option key={action} value={action} disabled={action === "waive_misses" && !data.rosterFrozenAt}>{hold.kind === "schedule_restoration" ? action === "apply_correction" ? "Restore game" : "Keep settled result" : survivorActionLabel[action]}</option>)}
      </select></label>
      <label>Resolution reason<textarea required maxLength={500} value={reason} disabled={disabled} onChange={event => setReason(event.target.value)}/></label>
      <button className="primary-action" disabled={disabled || !action || !reason.trim()}>Resolve hold</button>
    </form>}
  </section>;
}

function RecordResultForm({ slug, seasonId, week, disabled, resolve }: { slug: string; seasonId: string; week: number; disabled: boolean; resolve: (resolution: Resolution) => Promise<void> }) {
  type GameResult = Extract<Resolution, { action: "record_result" }>["result"];
  const load = useCallback(() => api.survivorWeek(slug, seasonId, week), [slug, seasonId, week]);
  const { data, error, loading, refresh } = useSurvivorRead(load);
  const [gameId, setGameId] = useState("");
  const [status, setStatus] = useState<GameResult["status"]>("final");
  const [home, setHome] = useState("");
  const [away, setAway] = useState("");
  const [reason, setReason] = useState("");
  if (error) return <><ErrorSummary message={survivorErrorMessage(error)}/><button type="button" onClick={refresh}>Retry result week</button></>;
  if (!data) return <p role="status">Loading eligible games…</p>;
  const games = data.slate.games.filter(game => game.lockAt && game.lockAt <= data.asOf && !data.holds.some(hold => !hold.resolvedAt && hold.kind === "correction_review" && hold.gameId === game.gameId));
  if (!games.length) return <p>No locked games without pending correction review are available for this week.</p>;
  const game = games.find(game => game.gameId === gameId);
  const score = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  const valid = Boolean(game && reason.trim() && (status !== "final" || (score(home) && score(away))));
  const busy = disabled || loading;
  return <form onSubmit={event => {
    event.preventDefault(); if (!game || !valid || busy) return;
    const result: GameResult = status === "final" ? { status, homeScore: Number(home), awayScore: Number(away) } : { status, homeScore: null, awayScore: null };
    void resolve({ action: "record_result", gameId: game.gameId, expectedResultId: game.result?.id ?? null, result, reason: reason.trim() });
  }}>
    <p><label>Game<select required disabled={busy} value={gameId} onChange={event => { setGameId(event.target.value); setHome(""); setAway(""); setReason(""); setStatus("final"); }}>
      <option value="">Choose a locked game</option>{games.map(game => <option key={game.gameId} value={game.gameId}>{survivorMatchup(game)}</option>)}
    </select></label></p>
    {game && <><p>{game.result ? <>Current evidence: <ResultEvidence evidence={game.result}/></> : "No current result evidence."}</p>
      <div className="survivor-result-inputs"><label>Official result<select value={status} disabled={busy} onChange={event => setStatus(event.target.value as GameResult["status"])}><option value="final">Final score</option><option value="cancelled">Canceled (void)</option><option value="no_contest">No contest (void)</option></select></label>
        {status === "final" && <><label>Away score ({game.awayTeamName})<input type="number" required min="0" step="1" value={away} disabled={busy} onChange={event => setAway(event.target.value)}/></label>
        <label>Home score ({game.homeTeamName})<input type="number" required min="0" step="1" value={home} disabled={busy} onChange={event => setHome(event.target.value)}/></label></>}
      </div><p><label>Result reason and source<textarea required maxLength={500} value={reason} disabled={busy} onChange={event => setReason(event.target.value)}/></label></p></>}
    <button className="primary-action" disabled={!valid || busy}>Record official result</button>
  </form>;
}
