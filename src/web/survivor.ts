import { useCallback, useEffect, useRef, useState } from "react";
import type { ReadSurvivorPoolView } from "../contracts/http";
import type { ReadSurvivorSeason, ReadSurvivorWeek } from "../contracts/survivor";
import { nflTeamName } from "../odds/nfl-schedule";
import { onSessionInvalidated } from "./api";

export type SurvivorPoolProps = { slug: string; view: ReadSurvivorPoolView; refreshPool: () => void };
export type SurvivorHold = ReadSurvivorSeason["holds"][number];
export type SurvivorGame = ReadSurvivorWeek["slate"]["games"][number];
export const survivorWeekHref = (slug: string, seasonId: string, week: number) => `/p/${slug}/picks/${encodeURIComponent(seasonId)}/${week}`;
export const latestSurvivorSeason = (view: ReadSurvivorPoolView) => view.activeSeason ?? view.closedSeasons[0];
export const survivorMatchup = (game: SurvivorGame) => `${game.awayTeamName} at ${game.homeTeamName}`;
export const survivorTeamLabel = (game: SurvivorGame | undefined, teamId: Parameters<typeof nflTeamName>[0]) => game?.homeTeamId === teamId ? game.homeTeamName : game?.awayTeamId === teamId ? game.awayTeamName : nflTeamName(teamId);
export const survivorGradeLabel = { win: "Win", loss: "Loss", tie: "Tie", void: "Void", miss: "No pick", ineligible: "Ineligible pick", excused: "Excused" } as const;
export const survivorHoldLabel = { correction_review: "Result correction review", schedule_restoration: "Restored game under review", delayed_results: "Delayed results", no_eligible_games: "No eligible games" } as const;
export const survivorRestorationPolicy = "A restored game can reopen a settled week only before any later week locks a game. After a later lock, the settled result stays in place.";
export const survivorActionLabel = { record_result: "Record official result", apply_correction: "Apply correction", keep_result: "Keep current result", acknowledge_delay: "Acknowledge delay", waive_misses: "Waive missed picks", resume_week: "Resume week", superseded: "Superseded" } as const;
export const survivorResultLabel = (result: NonNullable<SurvivorGame["result"]>["result"]) => result.status === "final" ? `${result.awayScore}–${result.homeScore} final (away–home)` : result.status === "cancelled" ? "Canceled (void)" : "No contest (void)";
export const parseSurvivorWeek = (week?: string) => /^(?:[1-9]|1[0-8])$/.test(week ?? "") ? Number(week) : undefined;

const dateTime = (zone?: string) => new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone: zone });
export const survivorLocalTime = (at: string) => dateTime().format(new Date(at));
export const survivorPacificTime = (at: string) => dateTime("America/Los_Angeles").format(new Date(at));

/** Call in a route-scoped component; stale reads cannot publish across refresh or session invalidation. */
export function useSurvivorRead<T>(load: () => Promise<T>) {
  const generation = useRef(0);
  const authorized = useRef(true);
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const refresh = useCallback(() => {
    if (!authorized.current) return;
    const current = ++generation.current;
    setState(previous => ({ data: previous.data, loading: true }));
    void load().then(data => {
      if (generation.current === current) setState({ data, loading: false });
    }).catch((error: unknown) => {
      if (generation.current === current) setState({ error, loading: false });
    });
  }, [load]);
  useEffect(() => {
    authorized.current = true;
    const unsubscribe = onSessionInvalidated(() => { authorized.current = false; ++generation.current; setState({ loading: false }); });
    refresh();
    return () => { authorized.current = false; ++generation.current; unsubscribe(); };
  }, [refresh]);
  return { ...state, refresh };
}
