import { readFile, writeFile } from "node:fs/promises";
import { nflWeekUrl, nflverseUrl, parseOfficialWeek, refreshWeek, verifySchedule } from "./nfl-calendar";

async function download(url: string, retry = true): Promise<string> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    if (retry && error instanceof Error && error.name === "TimeoutError") return download(url, false);
    throw new Error(`${url}: ${error}`);
  }
}

async function initialDraft(year: number) {
  const games = [];
  for (let week = 1; week <= 18; week++) {
    games.push(...parseOfficialWeek(await download(nflWeekUrl(year, week)), year, week));
  }
  return verifySchedule(year, games, await download(nflverseUrl));
}

try {
  const args = process.argv.slice(2);
  const refresh = args[0] === "--refresh-week";
  const output = args.at(-1);
  if (!output || (refresh ? args.length !== 4 : args.length !== 2 || !/^20\d\d$/.test(args[0]))) {
    throw new Error("Usage: tsx scripts/fetch-nfl-schedule.ts (YEAR | --refresh-week WEEK REVIEWED.json) NEW-DRAFT.json");
  }
  const draft = refresh
    ? await refreshWeek(JSON.parse(await readFile(args[2], "utf8")), Number(args[1]), download)
    : await initialDraft(Number(args[0]));
  // One row per matchup so a refresh produces a readable diff.
  const fields = Object.entries(draft).map(([key, value]) => {
    const json = Array.isArray(value) ? `[\n    ${value.map(row => JSON.stringify(row)).join(",\n    ")}\n  ]` : JSON.stringify(value);
    return `  ${JSON.stringify(key)}: ${json}`;
  });
  await writeFile(output, `{\n${fields.join(",\n")}\n}\n`, { flag: "wx" });
  const summary = refresh ? `Week ${args[1]} checked against reviewed revision ${draft.revision - 1}` : `${draft.games.length} NFL.com games matched nflverse across all 18 weeks`;
  console.log(`${draft.seasonYear}: ${summary}. ${draft.games.filter(g => !g.kickoff).length} kickoffs TBD. Draft only: ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
