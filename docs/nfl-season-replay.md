# NFL season replay — harness and schedule publication

## Run the replay

With Playwright Chromium installed (`npx playwright install chromium`), run `npm run test:e2e:nfl-season`. The smoke test runs the same 18-week timeline twice on fresh, migrated local storage and compares the canonical evidence and registered deadline evidence across runs. Once Survivor is wired, use `npm run test:e2e:nfl-season -- --grep 'Survivor'` to focus on that format, not to reproduce the full gate.

Phase 0 verifies the harness, provider publication, canonical results and odds, the authenticated odds surface at kickoff, and one real scheduled outbox drain. Phase 1B adds the exact synthetic weekly sets through the same validation and D1 publication rules as the [reviewed operator import](nfl-schedule-import.md). The replay job verifies the executed Vitest fixture and intentional mismatch cases against `scripts/nfl-season-fixture-manifest.ts`, in addition to the regular `ci` suite. The smoke case still does **not** exercise a Survivor, Super Contest, or Picks season, or publish a frozen contest sheet.

## Required CI check and evidence

The `CI` workflow's **NFL season replay** job runs on pull requests and pushes to `main`. It checks the actual Playwright JSON results against the explicit `requiredCases` manifest in `scripts/verify-nfl-season-replay.ts`. The sole required browser case in Phase 0 is the 18-week harness smoke. A case that is missing, skipped, duplicated, or not passed on its first run fails the job. Add the corresponding cases to the manifest as each real format is delivered. Production deployment waits for both `ci` and `NFL season replay`; the existing full PR browser suite, including Share regressions, remains advisory and unchanged.

Download the `nfl-season-replay` artifact from the workflow run. It contains `nfl-fixtures.json` (executed Vitest cases), `nfl-season-report.json` (executed cases and assertion details), `nfl-replay-run-*-weeks.json` (time, event counts, calendar and canonical digests, final lines and scores, and comparison status per week), and available `trace.zip` files from failed tests. A mismatch names the failing week and step; game comparisons print both rows. Partial reports are saved on assertion failure. Missing cases or failures before a browser context opens will not have a browser trace. Locally, the comparison files and any trace are under `test-results/`; open a trace with `npx playwright show-trace <path-to-trace.zip>`.

To reproduce CI's manifest check locally, run:

```sh
npx vitest run tests/fixtures/nfl-season.test.ts --reporter=json --outputFile=test-results/nfl-fixtures.json
PLAYWRIGHT_JSON_OUTPUT_FILE=test-results/nfl-season-report.json npm run test:e2e:nfl-season -- --forbid-only --retries=0 --reporter=line,json --output=test-results/nfl-season
node --import tsx scripts/verify-nfl-season-replay.ts test-results/nfl-season-report.json test-results/nfl-fixtures.json
```

All three commands must pass.

A repository maintainer must make this a merge requirement in GitHub. Once the workflow has reported the check, edit the active branch ruleset for `main` (**Settings → Rules → Rulesets**) or its classic branch protection rule (**Settings → Branches**). Enable required status checks and add the **NFL season replay** check from **GitHub Actions** (under the `CI` workflow) alongside existing required checks. Do not require the advisory `e2e` check. Confirm the next PR lists the replay check as required; the workflow alone cannot enforce merge protection.

## Driver seam for the format replays

- The Playwright fixture in `e2e/fixtures/local-worker.ts` opts in at **Worker startup** with `NFL_SEASON_REPLAY:1`. Ordinary fixture seed/renewal and legacy mutations are not installed in this mode; replay refuses to initialize a seeded feed. Do not reuse developer persistence. Replay is loopback-local, and production does not register the controls. Auth, sessions and security rate limits still use real time; the replay Worker does not accept the local user-header shortcut.
- `NflSeasonReplay.advance` sets a shared monotonic contest clock for Worker reads/validation, PoolDO commands, reveals and scheduled work. Set `page.clock.setFixedTime` on each participating page to the same instant before loading/asserting time-sensitive UI. Do not replace the server or Node wall clock.
- After the first `advance`, call `NflSeasonReplay.publishSchedule()` to publish the whole test calendar before any odds snapshot. The local route accepts no calendar rows or results. It constructs the calendar from the schedule fixture alone. Once Week N's provider snapshot is ingested, `publishSchedule(N)` publishes the next reviewed-link revision; it must follow Week N−1 and the IDs must already exist in D1. `schedule(N)` inspects the typed D1 week publication, including still-unmapped future fixtures. The default production source cannot read these replay revisions. The normal dev and browser-CI Wrangler migrations discover `0004_nfl_schedule.sql` through `src/db/migrations`; Worker Vitest installs it in isolated D1 as well.
- `NflSeasonReplay.publish` submits a **complete** as-of provider snapshot, including the terminal events of prior weeks. `runOddsCron` enforces normal poll cadence; advancing by one millisecond to test a lock does not imply another provider poll is due. Only the driver imports timed results, player scripts and reviewed answers; the local control knows the fixture schedule to check the allowed key set. It does not write scores or canonical offers itself. Its evidence read is local-only and does not stand in for the future product's schedule, pick or standings views.
- Use `alarms()` to inspect the actual pending deadlines. When behavior requires an alarm, supply its independently expected `{ poolSlug, deadline }` to `drain` at the deadline; missing, replaced or not-yet-due entries fail. The replay adapter mirrors the platform's single registered alarm per pool without arming a wall-clock alarm. `drain` consumes registered due alarms in deadline order (slug breaks ties), incorporates any registrations the real handlers make, and fails after 32 invocations rather than spinning. It runs at the **current** contest time, not the original deadline for overdue work. Advance to intervening deadlines and drain them before publishing later external facts when that distinction matters. At the same instant, choose and document whether provider publication happens before or after draining. Await each transition before starting the next. Replay invokes the real projection consumer inline to avoid waiting for wall-clock queue dispatch; it is not a Queue transport/retry test.
- In Phase 1+, use real, distinct browser sessions for the players; create, join and open with the app. Drive Ada's cards via UI, reload, submit opponents through their own authenticated normal requests, inspect visibility before/at kickoff, and project actual saved picks and standings into `checkWeek` without collapsing duplicate rows. Compare every row, week total and final rank/status; assert closure, archive and clean rollover. Keep official week publication and the frozen sheet on their real production paths as those features land.

## Survivor format foundation (Phase 1A)

Production and ordinary local startup do not allow Survivor creation. In loopback replay (`NFL_SEASON_REPLAY=1` at startup), a real signed-in session can call `POST /api/pools` with `poolType: "survivor"`. Omitted or explicit `"share"` requests retain the original Share behavior and idempotency identity. An exact creation retry reuses its original slug, format and PoolDO; changing the format with the same command key conflicts. If initialization was interrupted, an exact retry can resume the reservation after one minute while creation is enabled.

Use the authenticated pool gate's `poolType` for routing, not the Home directory projection. `GET /api/p/:slug/survivor/view` returns member-only pool and season metadata, even before a draft. A commissioner can draft a season via `POST /api/p/:slug/admin/seasons` with an integer `nflSeasonYear`; the draft pins `SURVIVOR_V1`. It cannot open until verified Week 1 schedule binding is available. Share accounting, odds, correction and export routes do not serve Survivor. Survivor picks, closure, exports and browser navigation are not implemented in this foundation.

## Isolated cases for future format checks

`e2e/fixtures/nfl-season/variations.ts` identifies the alternate player actions and timed provider observations. Apply one variant per fresh run; these are fixture expectations under the plan's **proposed** rules, not acceptance of unconfirmed product policy. Ada and Ben keep baseline cards unless stated otherwise.

| Case | Expected change versus baseline |
| --- | --- |
| Survivor repeat team | Week 2 Ada attempts TEN, her Week 1 team. Reject; save her baseline LAR instead. Used teams and standings remain baseline. |
| Survivor tie | Week 1 B is 17–17. Dee is eliminated Week 1 on a tie rather than a loss; Cam still misses and Ada/Ben are unchanged. |
| Survivor wipeout | Week 18 A becomes 20–27; B still finishes first. No winner while A is pending. At A final, both Ada and Ben lose in Week 18 and share first under the proposed rule; retain both elimination weeks/reasons. |
| Sixth or duplicate ATS selection | Reject Week 1 Super Contest slot F as a sixth selection; reject A twice in either ATS card. Keep the last valid card and baseline standings. |
| Partial Super Contest card | Save Ada's four Week 1 picks without A: A is missing, not a graded loss. Week 1 is 2½–1½; final is 62–27 with Ada first. |
| Missed Thursday | In Picks, omit B and reject Ada's attempt at kickoff; later games remain editable. Week 1 is 13½–1½; final is 244–27 with Ada first. |
| Saturday boundary | In Super Contest, Ada changes A to away just before the cutoff and cannot change back at it. A changes win → loss; Week 1 is 2½–1½ and final 62–27. Game B is locked independently at its Thursday kickoff. |
| Last-second edit | In Picks, Ada changes B to home at kickoff minus 1 ms; a reversal at kickoff is rejected. B changes win → loss; Week 1 is 13½–1½ and final 244–27. |
| Moving line | The provider moves A from −3 to −7½ after publication. Canonical live odds change; the future frozen sheet still grades Ada's −3 as a win, with baseline totals. |
| Postponed game | C goes from started to postponed to rescheduled, still in Week 1. Do not reopen a locked pick or grade it without a result. The delayed 24–21 still gives both ATS players a push and baseline totals. |
| Void | In ATS, D is no contest: both get ½ and keep the occupied slot. Final Super Contest totals are 62½–27½, Picks 244½–27½, with Ada still first. In Survivor's separate no-contest B variation, Dee advances without using TB, then misses in Week 2 if the baseline actions continue. |
| Corrected score | C corrects from 24–21 to 25–21 before Week 2. Ada gets a win instead of a push and Ben a loss instead of a push. Final totals: 63½–26½ and 245½–26½. No second change on a repeated observation or alarm. |
| Duplicate alarm | After consuming registered due work, drain again. No unregistered handler invocation or second state change. |