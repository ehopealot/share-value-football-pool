import { readFile, writeFile } from "node:fs/promises";
import { prepareReviewedNflSchedule } from "../src/odds/nfl-schedule";

try {
  const [manifest, output, ...extra] = process.argv.slice(2);
  if (!manifest || !output || extra.length) throw new Error("Usage: tsx scripts/prepare-nfl-schedule.ts REVIEWED.json OUTPUT.sql");
  const { report, sql } = prepareReviewedNflSchedule(JSON.parse(await readFile(manifest, "utf8")));
  await writeFile(output, `${sql}\n`, { flag: "wx" });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
