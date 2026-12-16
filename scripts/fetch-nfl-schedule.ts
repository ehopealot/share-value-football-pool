import { writeFile } from "node:fs/promises";
import { nflWeekUrl, nflverseUrl, parseOfficialWeek, verifySchedule } from "./nfl-calendar";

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

try {
  const [season, output, ...extra] = process.argv.slice(2);
  if (!/^20\d\d$/.test(season) || !output || extra.length) throw new Error("Usage: tsx scripts/fetch-nfl-schedule.ts YEAR NEW-DRAFT.json");
  const year = Number(season);
  const games = [];
  for (let week = 1; week <= 18; week++) {
    games.push(...parseOfficialWeek(await download(nflWeekUrl(year, week)), year, week));
  }
  const draft = verifySchedule(year, games, await download(nflverseUrl));
  // One row per matchup so a refresh produces a readable diff.
  const fields = Object.entries(draft).map(([key, value]) => {
    const json = Array.isArray(value) ? `[\n    ${value.map(row => JSON.stringify(row)).join(",\n    ")}\n  ]` : JSON.stringify(value);
    return `  ${JSON.stringify(key)}: ${json}`;
  });
  await writeFile(output, `{\n${fields.join(",\n")}\n}\n`, { flag: "wx" });
  console.log(`${year}: ${games.length} NFL.com games matched nflverse across all 18 weeks. ${games.filter(g => !g.kickoff).length} kickoffs TBD. Draft only: ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
