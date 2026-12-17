import { readFileSync } from "node:fs";
import { verifyFixtures } from "./nfl-season-fixture-manifest";
import type { JSONReport, JSONReportSpec, JSONReportSuite } from "@playwright/test/reporter";

// Paths are relative to Playwright's testDir; the default Chromium project is unnamed.
const requiredCases = [
  { file: "nfl-season.spec.ts", title: "NFL season replay harness smoke: 18 weeks of canonical inputs and controlled time", project: "" },
  { file: "nfl-season.spec.ts", title: "Survivor replay: 18 weeks, private picks, archive and clean rollover", project: "" },
  { file: "nfl-season.spec.ts", title: "Survivor replay: a Week 1 tie eliminates", project: "" },
  { file: "nfl-season.spec.ts", title: "Survivor replay: a Week 18 wipeout shares first after the final result", project: "" },
  { file: "nfl-season.spec.ts", title: "Survivor replay: a corrected result after a downstream lock requires audited review", project: "" },
  { file: "nfl-season.spec.ts", title: "Share regression: a legacy season opens, accepts a wager and settles", project: "" },
];

function listSpecs(suites: JSONReportSuite[]): JSONReportSpec[] {
  return suites.flatMap(suite => [...suite.specs, ...listSpecs(suite.suites ?? [])]);
}

function verify(report: JSONReport) {
  const specs = listSpecs(report.suites);
  let ok = report.errors.length === 0;
  for (const error of report.errors) console.error(`Playwright runner error: ${error.message}`);
  for (const { file, title, project } of requiredCases) {
    const label = `${file} › ${title}${project ? ` [${project}]` : ""}`;
    const matches = specs.filter(spec => spec.file === file && spec.title === title)
      .flatMap(spec => spec.tests.filter(test => test.projectName === project));
    const [test] = matches;
    let failure: string | undefined;
    if (matches.length === 0) {
      failure = "missing from Playwright report";
    } else if (matches.length > 1) {
      failure = `${matches.length} matching results`;
    } else if (test.status === "skipped" || test.expectedStatus === "skipped") {
      failure = "skipped (did not pass)";
    } else {
      const attempts = test.results.map(result => result.status);
      if (test.expectedStatus !== "passed" || test.status !== "expected" || attempts.length !== 1 || attempts[0] !== "passed") {
        failure = `expected status ${test.expectedStatus}, outcome ${test.status}, attempts: ${attempts.join(", ") || "none"}`;
      }
    }
    if (failure) {
      console.error(`FAIL ${label}: ${failure}`);
      ok = false;
    } else {
      console.log(`PASS ${label}`);
    }
  }
  return ok;
}

try {
  const [path, fixtures] = process.argv.slice(2);
  if (!path) throw new Error("usage: verify-nfl-season-replay.ts <Playwright JSON report> <Vitest JSON report>");
  const report = JSON.parse(readFileSync(path, "utf8")) as JSONReport;
  if (!verify(report)) process.exitCode = 1;
  else {
    if (!fixtures) throw new Error("Missing Vitest fixture report");
    verifyFixtures(JSON.parse(readFileSync(fixtures, "utf8")));
  }
} catch (error) {
  console.error(`Could not verify Playwright report: ${error}`);
  process.exitCode = 1;
}
