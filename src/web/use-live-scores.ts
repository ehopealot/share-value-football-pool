import { useEffect, useState } from "react";
import type { ReadActivity } from "../contracts/http";
import { api } from "./api";
import { emptyScores, type Scores } from "./projected-pnl";
import { loadLiveGameStates } from "./live-game-state";

type Wagers = ReadActivity["activity"]["wagers"];
export function useLiveScores(slug: string, wagers?: Wagers, week?: string, confirmLive = false) {
  const [snapshot, setSnapshot] = useState<{ liveEventIds: Set<string>; failures: number; scores: Scores }>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!wagers) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const candidates = wagers.filter(w => w.status === "open" && (!week || w.weekStart === week));
      const now = Date.now();
      const [state, scores] = await Promise.all([
        confirmLive ? loadLiveGameStates(candidates, now, id => api.matchupBox(slug, id), () => active) : { liveEventIds: new Set<string>(), failures: 0 },
        candidates.some(w => w.legs?.some(l => !l.grade && Date.parse(l.eventStartsAt) <= now)) ? api.scores(slug).catch(() => emptyScores) : emptyScores,
      ]);
      if (!active) return;
      setSnapshot({ ...state, scores });
      timer = setTimeout(refresh, 60_000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [slug, wagers, week, confirmLive]);
  return snapshot;
}
