import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { requiredFixtures, verifyFixtures } from "../scripts/nfl-season-fixture-manifest";

it("requires every fixture and negative check to execute exactly once and pass", () => {
  const assertionResults = requiredFixtures.map(title => ({ title, status: "passed" }));
  const check = (rows: typeof assertionResults) => verifyFixtures({ testResults: [{ name: resolve("tests/fixtures/nfl-season.test.ts"), assertionResults: rows }] });
  expect(requiredFixtures).toContain("rejects the wrong elimination week and premature winner");
  expect(requiredFixtures).toContain("accounts for every Survivor member, used team, miss and elimination");
  expect(() => check(assertionResults)).not.toThrow();
  expect(() => check([])).toThrow(/missing/);
  expect(() => check(assertionResults.slice(1))).toThrow(/missing/);
  expect(() => check([...assertionResults, assertionResults[0]])).toThrow(/duplicate/);
  expect(() => check([{ ...assertionResults[0], status: "pending" }, ...assertionResults.slice(1)])).toThrow(/pending/);
});

const verifier = resolve(import.meta.dirname, "../scripts/verify-nfl-season-replay.ts");
// Playwright JSON paths are relative to the configured testDir, not the repository root.
const file = "nfl-season.spec.ts";
const title = "NFL season replay harness smoke: 18 weeks of canonical inputs and controlled time";
const passingTest = { projectName: "", expectedStatus: "passed", status: "expected", results: [{ status: "passed" }] };
const spec = { file, title, tests: [passingTest] };
const releaseCases = [
  "Survivor replay: 18 weeks, private picks, archive and clean rollover",
  "Survivor replay: a Week 1 tie eliminates",
  "Survivor replay: a Week 18 wipeout shares first after the final result",
  "Survivor replay: a corrected result after a downstream lock requires audited review",
  "Share regression: a legacy season opens, accepts a wager and settles",
].map(title => ({ ...spec, title }));
const allSpecs = [spec, ...releaseCases];
const report = (specs: unknown[], errors: unknown[] = []) => ({ suites: [{ file, specs }], errors });

function verify(json?: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "nfl-replay-report-test-"));
  try {
    const path = join(directory, "report.json");
    if (json !== undefined) writeFileSync(path, JSON.stringify(json));
    const fixtures = join(directory, "fixtures.json");
    const assertionResults = requiredFixtures.map(title => ({ title, status: "passed" }));
    writeFileSync(fixtures, JSON.stringify({ testResults: [{ name: resolve("tests/fixtures/nfl-season.test.ts"), assertionResults }] }));
    const result = spawnSync(process.execPath, ["--import", "tsx", verifier, path, fixtures], { encoding: "utf8", timeout: 10_000 });
    if (result.error) throw result.error;
    return { exitCode: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("NFL season required-case verification", () => {
  it("requires the smoke and all format cases from actual Playwright results, even in a nested suite", () => {
    const result = verify({ suites: [{ file, specs: [], suites: [{ file, specs: allSpecs }] }], errors: [] });
    expect(result.exitCode).toBe(0);
    for (const { title } of allSpecs) expect(result.output).toContain(`PASS ${file} › ${title}`);
  });

  it.each(releaseCases.map(({ title }) => title))("fails closed when the release case is missing or skipped: %s", title => {
    const missing = verify(report(allSpecs.filter(spec => spec.title !== title)));
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain(`FAIL ${file} › ${title}: missing`);
    const skipped = verify(report(allSpecs.map(spec => spec.title === title
      ? { ...spec, tests: [{ ...passingTest, expectedStatus: "skipped", status: "skipped", results: [] }] }
      : spec)));
    expect(skipped.exitCode).toBe(1);
    expect(skipped.output).toContain(`FAIL ${file} › ${title}: skipped`);
  });

  it("fails for a missing case even if the same title passed in another file or project", () => {
    const result = verify(report([{ ...spec, file: "other.spec.ts" }, { ...spec, tests: [{ ...passingTest, projectName: "other" }] }]));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`FAIL ${file} › ${title}: missing from Playwright report`);
  });

  it("fails for a skipped required case, which Playwright can otherwise exit zero for", () => {
    const result = verify(report([{ ...spec, tests: [{ ...passingTest, expectedStatus: "skipped", status: "skipped", results: [{ status: "skipped" }] }] }]));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`FAIL ${file} › ${title}: skipped`);
  });

  it.each([
    ["did not execute", { results: [] }],
    ["expected failure", { expectedStatus: "failed", results: [{ status: "failed" }] }],
    ["failed", { status: "unexpected", results: [{ status: "failed" }] }],
    ["timed out", { status: "unexpected", results: [{ status: "timedOut" }] }],
    ["passed only on retry", { status: "flaky", results: [{ status: "failed" }, { status: "passed" }] }]
  ])("fails when a required case %s", (_label, test) => {
    const result = verify(report([{ ...spec, tests: [{ ...passingTest, ...test }] }]));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`FAIL ${file} › ${title}:`);
  });

  it("rejects duplicate required results rather than choosing one", () => {
    const result = verify(report([spec, spec]));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`FAIL ${file} › ${title}: 2 matching results`);
  });

  it("rejects a runner error even when the required case passes", () => {
    const result = verify(report(allSpecs, [{ message: "runner teardown failed" }]));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Playwright runner error: runner teardown failed");
  });

  it("fails closed when the Playwright report was not written", () => {
    const result = verify();
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Could not verify Playwright report");
  });
});
