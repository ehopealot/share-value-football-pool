import { nflReplayPrefix, type ReplayAlarm, type ReplayEvidence } from "../../../src/worker/nfl-season-replay-contract";
import { replaySnapshot, type ReplayObservation } from "./feed";
import { rolloverSeasonYear } from "./schedule";
import type { PublishedNflWeek } from "../../../src/odds/nfl-schedule";

export type ReplayAlarms = { currentTime: string; pending: ReplayAlarm[] };

/** The driver may change only external facts, the clock and dispatch of registered work. */
export class NflSeasonReplay {
  constructor(private readonly baseURL: string) {}

  private async control<T>(route: string, data?: unknown): Promise<T> {
    const response = await fetch(`${this.baseURL}${nflReplayPrefix}/${route}`, data === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
    });
    if (!response.ok) throw new Error(`NFL replay ${route} HTTP ${response.status}: ${await response.text()}`);
    return await response.json() as T;
  }

  advance(currentTime: string) { return this.control<{ currentTime: string }>("time", { currentTime }); }
  publishSchedule(throughWeek = 0) { return this.control<{ published: boolean }>("schedule", { throughWeek }); }
  publishRolloverSchedule() { return this.control<{ published: boolean }>("schedule", { seasonYear: rolloverSeasonYear }); }
  schedule(week: number) { return this.control<PublishedNflWeek>(`schedule/${week}`); }
  async publish(asOf: string, observations?: readonly ReplayObservation[]) {
    const poll = await this.control<{ operationalOutcome: string; events: number; offers: number }>("feed", { asOf, events: replaySnapshot(asOf, observations) });
    if (poll.operationalOutcome !== "published") throw new Error(`NFL replay ${asOf}: expected an actual provider publication, received ${JSON.stringify(poll)}`);
    return poll;
  }
  evidence() { return this.control<ReplayEvidence>("evidence"); }
  alarms() { return this.control<ReplayAlarms>("alarms"); }
  drain(required?: ReplayAlarm) { return this.control<ReplayAlarms & { ran: ReplayAlarm[] }>("alarms", { required }); }
}
