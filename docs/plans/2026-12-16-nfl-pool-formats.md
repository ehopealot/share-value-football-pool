# NFL Pool Formats Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Ship three independently usable NFL formats in order: Survivor, Vegas Super Contest (five games against the spread per week), then Picks (every game against the spread per week). Keep existing Share pools working throughout.

**Architecture:** Keep the existing private pool, membership, commissioner, message board and season lifecycle. Each pool has one permanent format; each season pins its rules version. D1 supplies the NFL schedule, frozen lines and results; the pool’s SQLite Durable Object (PoolDO) owns entries, picks, locks, grades and standings. Build weekly picks with Survivor; add spread scoring once for both ATS formats. Do not model picks as zero-stake wagers.

**Tech Stack:** React, TypeScript, Zod, Hono, Cloudflare Workers, D1, SQLite Durable Objects, Vitest and existing browser CI.

---

## Proposed playing rules — confirm before implementing each format

The order, NFL-only scope and weekly ATS pick counts are requirements. The following are recommended defaults, not claims about an official contest or decisions already made.

| | Survivor | Vegas Super Contest | Picks |
|---|---|---|---|
| Weekly task | Pick one outright winner. No team twice in a season. | Pick five distinct games ATS, one side per game. | Pick one side ATS in every game on the published slate. |
| Editing | Change to another unstarted game until the selected game kicks off. | Change unlocked choices until Saturday 1 p.m. Pacific. Earlier games lock individually at kickoff. | Save in batches. Each game locks at its own kickoff. |
| Missed pick | Eliminated at the last available kickoff. | Zero for each empty slot; keep submitted picks. | Zero for each missed game; keep playing the rest of the week. |
| Results | Win advances. Loss or tie eliminates. | 1 point per cover, ½ per push, 0 per loss. | Same scoring as Super Contest. |
| Finish | Last survivor wins after the entire week resolves. If all remaining players go out together, they share first. Remaining survivors at season end tie. | Most season points wins; tied totals share rank. | Same, with weekly standings as well as season totals. |

- **Season:** NFL regular season only, Week 1 through the final regular-season week. One entry per active member, including the commissioner. Freeze the roster at the first kickoff of Week 1; joining later does not create an entry this season. Suspension blocks submissions, not historical results. No rebuys, multi-entry, playoff rules, confidence points or configurable tiebreakers in v1.
- **Visibility:** Only the owner sees unstarted selections. Even after a Saturday deadline, reveal each pick to the pool at its game’s kickoff, not at the contest deadline. Do not expose other members’ remaining slots, used teams or unpublished revisions early. Show local deadlines and the official contest time zone.
- **Exceptions:** Before lock, remove a confirmed cancellation and prompt affected players to replace it. After lock, a confirmed void advances a Survivor entrant without using the team; a void ATS pick scores ½ and occupies its slot. A postponement stays with its original week; never reopen a locked pick. If no result by the next week’s opening, require documented resolution before advancing Survivor. A missing feed record alone is never a loss or a void.
- **Confirm first:** Is a shared win on a Survivor wipeout preferable to bringing everyone back? Should Super Contest use Saturday’s cutoff or rolling kickoffs? Should regular-season pools be allowed to start after Week 1? Resolve these before pinning the respective rulesets.

## Delivery sequence

Use separate PRs against `main` for the steps below. For each step write the indicated failing tests first, run them, implement, rerun and commit. Keep new formats unavailable at pool creation until their own acceptance gate passes. Do not wait for ATS work to release Survivor.

### 0. Build a repeatable full-season E2E test before the first format

**Deliverable:** One synthetic 18-week NFL season, a scripted set of player actions for all three formats, and an independent answer key. Build the fixture, clock, replay driver and checks first. Phase 0 can prove the harness works; it cannot prove a format works before that format exists. Each subsequent phase must connect its real UI and backend to this same season before launch.

**0A. Define the season and the answers before writing the grading code.**

- [ ] Create `e2e/fixtures/nfl-season/` with separate schedule/line inputs, timed result updates, member action scripts and reviewed expected outcomes. Use fixed timestamps, stable game/team IDs and no live services. Validate 32 teams, 18 weeks, 272 games, 17 games and one bye per team, no team playing twice in a week. Include 16-game and 13-game weeks, Thursday, international, Sunday and Monday kickoffs and a daylight-saving transition. Do not make the future results or answer key available to the app.
- [ ] Pin the entire roster: Ada is commissioner and plays against Ben in both ATS pools. Survivor adds Cam and Dee. Compare exact key sets (including extra members and picks). In Week 18 resolve B before A: Ben loses, Ada is pending, no winner yet. Separately make Ada lose too and verify the approved wipeout rule.
- [ ] Use the following five game slots each week (different matchups; scores shown home first). Ada picks the indicated sides in both ATS pools; Ben picks the opposite sides. Keep these fixed examples simple enough to check by hand.

| Game | Frozen home line | Final | Ada's side | Expected grade | Points |
|---|---:|---:|---|---|---:|
| A | −3 | 27–20 | Home −3 | Win | 1 |
| B | −2½ | 17–21 | Away +2½ | Win | 1 |
| C | −3 | 24–21 | Home −3 | Push | ½ |
| D | +3½ | 20–17 | Home +3½ | Win | 1 |
| E | −6½ | 24–21 | Home −6½ | Loss despite winning outright | 0 |

- [ ] **Super Contest:** Ada goes 3–1–1 for 3½ each week; Ben goes 1–3–1 for 1½. Assert exactly 90 graded selections each and final totals **63 vs 27**. **Picks:** For the other 182 games, use home −1½, final 24–20, Ada home and Ben away. Assert 272 grades each, **245 vs 27** points. A 13-game week gives Ada 11½ and Ben 1½. In both formats verify each player's actual named team, line, grade and running points, not just the winner.
- [ ] **Survivor:** Schedule a different home team in slot A every week. Ada takes A all 18 weeks. Ben takes A through Week 17, then the home loser in B in Week 18 (reserve a team he hasn't used). Cam misses Week 1, Dee takes the home loser in B in Week 1. Expect two survivors through Week 17, then Ada alone after Week 18. Verify elimination reason/week and used-team lists. Ensure a previously used team is available for an attempted illegal repeat in a later week.
- [ ] In `tests/fixtures/nfl-season.test.ts`, verify the schedule and reconcile the answer key with those fixed totals. Expected grades come from the fixture, never production grading, standings or pick validators. Prove the checker fails on a deliberately incorrect grade, missing pick, duplicate and wrong elimination week. Report format, week, player, game, expected and actual on failure.

**0B. Drive the real application with controlled time and results.**

- [ ] Reuse `e2e/fixtures/local-worker.ts` for fresh isolated storage. Extend `src/worker/test-controls.ts` and `src/durable/local-pool-do.ts` only on the local path: the current clock changes reads only and the result control accepts two event IDs. Allow the known season fixtures, disable automatic fixture renewal during replay, and supply one simulated contest time for publication, pick validation, reveals, scheduled work and UI. Keep real auth/session time separate. Test that production exposes none of these controls.
- [ ] Opt into replay at Worker startup **before** the normal seed. Skip that seed: persisted poll times floor later ingestion timestamps. Feed complete as-of snapshots through `OddsIngestion`/`runOddsCron`, never deltas that mark other games omitted or direct writes of final results. Smoke-test canonical events, lines and scores now; test official week publication in Phase 1 and frozen sheets in Phase 2.
- [ ] Inject contest time and scheduling with production defaults. In replay, suppress wall-clock dispatch, record actual requested deadlines and drain only registered due tasks in order with a bounded iteration limit. Fail if a required alarm is missing; prove this with a negative test. The unconditional local alarm endpoint is not proof of scheduling.
- [ ] Add `e2e/nfl-season.spec.ts` and a `test:e2e:nfl-season` script in `package.json`. Start with a harness smoke case: advance through all 18 weeks, ingest synthetic inputs through the normal provider boundary and verify the published evidence and time transitions. Control only external facts, time and due work. Never insert picks, grades, standings or winners into storage. No real-time sleeps or calendar dependency.
- [ ] As each format lands, use separate authenticated Playwright sessions for commissioner and players. Create, join and open through the app. Each week submit Ada's full card through the UI, reload to verify persistence and use normal authenticated requests for bulk opponent submissions. Advance across deadlines, check another member's and commissioner's visibility, inject scores, run due alarms and compare **every** saved pick, grade, weekly total, season total and rank or survival status to the answer key. Verify final closure, archived standings and clean next-season entries. Repeat on fresh storage with identical outcomes.
- [ ] Add isolated variations to the same schedule so the baseline stays auditable: repeat team, Survivor tie and wipeout, sixth ATS pick, duplicate game, partial card, missed Thursday, Saturday boundary, last-second edit, moving line, postponement, void, corrected score and duplicate alarm. Pin the expected rejection or exact changed grade and downstream standings for each. Example: correct game C to 25–21 before the next week opens; Ada gains ½ and Ben loses ½ in both ATS pools exactly once. Replaying that result must change nothing.

**0C. Make the replay a release requirement.**

- [ ] Document `npm run test:e2e:nfl-season` for a full run and `npm run test:e2e:nfl-season -- --grep 'Survivor'` for a focused run once wired. In CI explicitly require the harness and each delivered format; missing or skipped required cases fail the gate. Save a per-week comparison report and failure trace. Phase 0 passes on fixture validation, intentional mismatch detection and the 18-week harness smoke case only. Do not report unimplemented formats as tested.
- [ ] In `.github/workflows/ci.yml` add a blocking replay job for PRs and main, separate from the allow-failure browser job. Require it for deploy and configure the required merge check. Compare actual executed tests against an explicit manifest, preserve Share regression coverage, configure Playwright failure tracing and upload artifacts even on failure. Negative-test a skipped and a missing required case.
- [ ] Starting in Phase 2, change one unlocked pick for the same account and game in one pool only. Check the other pool’s team, revision and grade do not change. Repeat between both ATS pools in Phase 3.
- [ ] Phase 1 requires the Survivor replay; Phase 2 requires Survivor and Super Contest; Phase 3 requires all three against identical game inputs, including a shared-account check that entries and grades stay isolated across pools. Run these alongside the existing Share regressions. If approved rules change, review the expected answers before changing the app, never regenerate them from observed app output.

### 1. Survivor — build the first complete weekly pool

**1A. Separate format from Share accounting.**

- [ ] Add `poolType` to creation and pool reads in `src/contracts/http.ts`, `src/durable/pool-commands.ts`, `src/worker/routes.ts`, `src/services/pool-registry.ts` and `src/services/pool-command-client.ts`. Initially enable only `share` and gated `survivor`. Reject unknown values. Preserve old create requests, initialization fingerprints and command replays as Share; changing format with the same command key must conflict.
- [ ] Migrate existing pools to `share` in `src/durable/schema.ts`. Pin `SURVIVOR_V1` and NFL season year at season creation. In `src/durable/pool-do.ts` guard joins, season creation/open/close, commands and reads by format. Reuse season states, not automatic share account creation, share pricing, default orders, Super Bowl reconciliation or zero-float closure. Reject cross-format commands even via direct API calls.
- [ ] Return format-specific views rather than dummy balances. Include a format label in membership projections and Home; never authorize from a projection. Extend `tests/worker/create-pool-saga.integration.test.ts` and `tests/durable/pool-authority.test.ts` for legacy pools, replay, wrong-format requests and one user in multiple formats.

**1B. Establish a reliable NFL calendar.**

- [ ] Start with `tests/odds/nfl-schedule.test.ts` (new): a bye week, overseas kickoff, holiday slate, flex change, postponed game, rematch, duplicate ID, missing event, preseason and playoffs. Prove one exact expected game set per week, independent of odds availability.
- [ ] The current `src/contracts/provider.ts` has no official week or stable franchise IDs. Verify a documented schedule source before launch; if unavailable, use a reviewed season schedule import with a validation report. Do not infer completeness from the moving `market_offer` table, `postseason = 0` or `src/domain/betting-week.ts`.
- [ ] Add `src/db/migrations/0004_nfl_schedule.sql` and `src/odds/nfl-schedule.ts` for season, phase, official week, game ID, stable team IDs, kickoff, status and mapping to `sports_event.provider_event_id`. Validate home/away orientation, flag ambiguous remaps and track schedule revisions. Publish each verified week to pools, retaining game identity through schedule changes. Survivor must work with no spread at all.

**1C. Accept, lock and grade Survivor picks.**

- [ ] Add `tests/domain/survivor.test.ts` and `tests/durable/weekly-picks.test.ts`. Cover repeat teams including aliases, changed picks, simultaneous saves, clock boundaries, misses, ties, voids, all-out, one left, and Week 18 with multiple survivors.
- [ ] Add season entries, week/game snapshots, versioned pick revisions and result/grade history in `src/durable/schema.ts`. Index by season/week/member and game. Implement `src/durable/pick-commands.ts` and `src/domain/survivor.ts`. Validate the actor, active entry, season, week, game, selected team and expected revision atomically. Use existing command idempotency. Check both the old and new game's lock against server time at commit; a late alarm cannot extend a deadline.
- [ ] In `src/durable/pool-do.ts`, `src/durable/alarm.ts` and `src/durable/scheduling.ts`, schedule the earliest due lock, missed-pick check, result retry or outbox task. Reuse `src/odds/result-source.ts` plus schedule status for postponements. Process even weeks with no submitted picks. Repeated alarms and identical result versions must have no additional effect.
- [ ] Resolve the full week before declaring winners. Record elimination week, reason and used teams. Recompute from the earliest corrected game before the next week opens. Once later picks are locked, require audited review of downstream eligibility; never silently erase picks or invent replacement selections. Preserve closed-season history across rollover.

**1D. Release Survivor.**

- [ ] Update `src/web/pages/NewPoolPage.tsx`, `src/web/components/Layout.tsx`, `src/web/router.tsx`, `src/web/api.ts` and the existing overview, rules, season admin and history pages. Use the current ribbons and tables. Add `src/web/pages/WeeklyPicksPage.tsx` with the week, matchup, kickoff, available/used teams, saves and confirmation. Show survivor counts, picks by week and elimination reasons in standings. Eliminated members can follow along. Hide share-only links and controls.
- [ ] Centralize reveal filtering in `src/durable/views.ts`. Check member, commissioner, archive, export, activity and projection paths. Extend `src/services/audit-export.ts` and `docs/restore-drill-runbook.md` for new records; verify full infrastructure recovery separately from redacted member exports. Add `tests/durable/privacy-outbox.test.ts` cases before and at kickoff.
- [ ] **Release gate:** Pass the full Phase 0 Survivor replay from signup through Week 18, including separate correction and elimination cases, final standings and next season. Verify that a player cannot replace a started pick and a commissioner cannot view it early. Confirm a legacy Share season still opens, accepts wagers and settles. Enable Survivor creation only after green CI.

### 2. Vegas Super Contest — introduce ATS once

**2A. Publish one fixed spread sheet.**

- [ ] Add `tests/odds/contest-lines.test.ts`, `src/db/migrations/0005_nfl_contest_lines.sql` and `src/odds/contest-lines.ts`. Use `src/odds/canonicalize.ts` and `src/worker/cron.ts` to capture a common sheet before the week’s first kickoff (proposed Wednesday noon Pacific, earlier for exceptional schedules). Snapshot both teams, signed home spread, source, retrieval time and version. Publish atomically and copy the sheet ID and terms into each pool. Never use the member’s live line or a later closing line.
- [ ] Validate opposite spreads, including zero. Retry missing lines until the published cutoff; show a visible unavailable status rather than fabricating pick’em. For Super Contest exclude unlined games before publication; if fewer than five remain, block publication and alert for resolution. Never change a published number in place. Test provider movement, replays, conflicting team order, stale data and a late-created pool using the same sheet.

**2B. Add five-pick cards and scoring.**

- [ ] Introduce `SUPER_CONTEST_V1` and `src/domain/ats.ts`. Reuse spread grading in `src/domain/grading.ts` with the selected side’s signed line; store integer half-points (2/1/0). Test home −3 winning by 3 = push, away +3 losing by 2 = cover, pick’em, fractional spreads and corrected scores. Recompute totals from unique effective grades, not repeated increments.
- [ ] Extend the weekly command, view and page from Survivor. Permit partial saves, reject a sixth game or opposing sides on one game, preserve every locked slot across edits, and enforce the Saturday cutoff server-side. Show “3 of 5 saved”, each frozen number, the deadline, weekly W–L–P, misses and season points. Explain missing-pick consequences before cutoff.
- [ ] **Release gate:** Pass both full-season replays. `tests/durable/super-contest.test.ts` and browser CI cover Thursday lock, Saturday cutoff, hidden Sunday selections, a moving line, a four-pick week, a corrected final and tied season leaders. Verify 3 wins, 1 push and 1 loss = 3½ points. Release separately after Survivor regression checks.

### 3. Picks — expand the ATS card to every game

- [ ] Add `PICKS_V1` as a second policy in `src/domain/ats.ts`, not a second line feed or scoring engine. Required selections equal the complete verified weekly game set, never a fixed 16 or the subset currently carrying odds. Require a valid frozen line for every eligible game. Flag and resolve missing lines before publication; if impossible, publish an explicit, audited exception to all players before opening rather than silently shrinking the slate.
- [ ] Reuse `src/durable/pick-commands.ts` and `src/web/pages/WeeklyPicksPage.tsx`. Remove the five-slot ceiling and Saturday cutoff only for Picks. Group by kickoff, show remaining games, allow partial saves, and keep later games editable after earlier ones lock. On a stale save, preserve confirmed choices and let the member retry only unlocked changes. Show weekly and cumulative points with missed games separate from losses.
- [ ] **Release gate:** Pass all three full-season replays. `tests/durable/all-games-picks.test.ts` covers a 13-game bye week, full 16-game week, missing line, international kickoff, reschedule, duplicate side, incomplete card, correction and season rollover. Verify a missed Thursday game does not block Sunday picks, and Super Contest still rejects six. Enable Picks after all four formats pass CI.

## Verification and rollout

Run focused suites as files land, for example `npx vitest run tests/domain/survivor.test.ts tests/durable/weekly-picks.test.ts`, then `npm run typecheck`. Add browser cases under `e2e/` for CI; do not run e2e locally by default. Update `PRODUCT.md`, `docs/architecture.md` and `docs/operations.md` with each release. Include alerts and a recovery procedure for incomplete schedules, missing lines, delayed results and disputed grades. If rollout fails, disable new creation for that format while retaining reads, deadlines and grading for pools already running. Do not roll back to a build that treats new pool types as Share.
