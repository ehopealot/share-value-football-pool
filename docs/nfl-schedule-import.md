# Reviewed NFL schedule publication (Phase 1B)

The calendar is separate from Share's odds and betting week. No production calendar is bundled, no feed URL is assumed to supply official weeks, and no public, pool-admin, or production Worker import route exists. This runbook is for an authorized operator. Creating a Survivor pool and inviting members do not require this import. Schedule publication does not automatically open a season.

## Fetch the week assignments

```sh
npx tsx scripts/fetch-nfl-schedule.ts 2026 /tmp/nfl-2026-draft.json
```

Use the season's starting year. This operator command reads the 18 public [NFL.com weekly pages](https://www.nfl.com/schedules/2026/by-week/week-1) for official game IDs, designated teams and UTC kickoffs. It independently matches every week and ordered matchup against the [nflverse schedule](https://github.com/nflverse/nflverse-data/releases/tag/schedules) ([game ID format](https://nflreadr.nflverse.com/articles/dictionary_schedules.html)). It does not infer weeks from dates, odds or scores. The NFL's TBD times remain `null`, even when the other source supplies placeholders. The command stops on a changed page format, conflicting games, unknown statuses or incomplete season. No live app request depends on either website.

The [2026 snapshot](nfl-2026-draft.json) is an example captured December 16, 2026: 272 matching games, 20 unannounced kickoffs (four in Week 17 and all of Week 18). It is **not** a production seed. Initial publication must precede the season opener. The command creates a new unsigned draft, never writes to D1, and cannot approve its own output. Use the full-season fetch only while every game is `SCHEDULED`. Never replace an existing revision with a fresh initial draft.

## Fill newly announced kickoffs during the season

Start with the **last published, reviewed manifest** (not the unsigned example). For example, to check Week 18:

```sh
npx tsx scripts/fetch-nfl-schedule.ts --refresh-week 18 reviewed.json /tmp/week-18-draft.json
```

This reads only the requested NFL.com week, so earlier finals or postponements cannot block it. It checks every official ID and home/away pairing against the previously verified slate. It fills only missing times on scheduled games, preserves existing kickoffs, statuses and provider links, and writes an unsigned full draft for the next revision. No new times means no output file. Review the diff, independently confirm the times, and follow the publication steps below. Start subsequent updates from the latest accepted revision.

If the selected week itself includes a non-`SCHEDULED` game, the fetch stops. For a mixed-status week or a flex of an already announced time, copy the last published manifest, increment the revision, clear prior approval and amend only the affected fields by official game ID using the NFL announcement. Preserve all other rows and provider links. Resolve any identity or matchup discrepancy before proceeding. Record the new evidence and obtain fresh review as below.

## Prepare and review the evidence

1. Save the NFL's official **regular-season** schedule release and any later official updates for the named season. Record source references and retrieve dates. Keep the original evidence, normalized manifest, validation report, emitted SQL, and approval together in the operator record. Do not use replay data, a forecast, the odds board, or a provider's `postseason: false` flag to determine the slate. If the official evidence is incomplete or conflicting, stop and resolve it before publishing.
2. Use the generated `weeks` and `games` instead of transcribing matchups. If the two sources disagree, resolve the discrepancy against the official release and updates. Check the normalized `games` rows against that evidence: designated home/away (including overseas and other neutral sites), time zone/UTC instant, franchises, and statuses. Use the source's stable game ID when available. Otherwise assign one permanent, unambiguous ID per fixture and retain the source crosswalk; never use the kickoff, matchup, provider ID, or list position alone as identity. A rematch is a different game ID, even with identical sides. A postponed game keeps its original ID and week.
3. Have a second operator review both artifacts against the source. Record the reviewer, reference to that evidence, and the reason for the publication. Before wiring a production season, verify the schedule for that **actual** season and the provider identity crosswalk; tooling validates structure and D1 evidence, not the authenticity or independence of the review.

The JSON file has exactly these fields:

| Location | Fields |
| --- | --- |
| Manifest | `seasonYear` (NFL season's starting year), `phase: "regular"`, `revision` (integer, starts at 1), `review`, `weeks`, `games` |
| `review` | `reference` (reference to archived official evidence/checklist), `reviewer`, `reason` (including the explanation of all corrections/remaps in this revision, or reference to that decision) |
| Each `weeks` row | `week` (1–18), `gameIds` (exact reviewed IDs for that week) |
| Each `games` row | `id`, `week`, `home`, `away`, `kickoff` (UTC ISO string with milliseconds or `null` if officially TBD), `status` (`scheduled`, `postponed`, `cancelled`, `no_contest`), `providerEventId` (exact `sports_event.provider_event_id` or `null`) |

Use the stable franchise codes in `src/odds/nfl-schedule.ts` (e.g. `KC`, `LAC`, `LAR`, `WAS`); don't invent aliases. Game and provider IDs use ASCII letters, digits, `-`, `_` (start with a letter/digit, max 64). The current regular-season model requires 32 franchises, 272 games, 18 exact weekly sets, and 17 games plus one bye per franchise. Keep confirmed cancellations/no-contests in the calendar as explicit statuses rather than removing them. Do not include scores, live results, lines, or spreads.

**Advance import:** Publish the full verified calendar before its first known kickoff. Leave `providerEventId: null` where the provider has not yet issued a verifiable ID; leave officially TBD kickoffs `null`, not estimated. All 18 verified sets can be published this way. A published week is calendar evidence, not proof that every kickoff is ready for entry or that every result can be reconciled. The pool binding phase must hold opening when required lock deadlines are TBD and hold resolution when result evidence is missing.

## Validate and publish

Generate the publication statement and validation report offline. Use a new output filename for each attempt; the preparer does not overwrite a previous SQL artifact and does not contact D1.

```sh
npx tsx scripts/prepare-nfl-schedule.ts /path/to/reviewed.json /path/to/publication.sql > /path/to/validation-report.json
sha256sum /path/to/reviewed.json /path/to/publication.sql /path/to/validation-report.json
```

Require exit 0. Reconcile the report's exact week sets, bye franchises, TBD dates and unmapped IDs against the review. For subsequent revisions review a diff against the last accepted manifest, including all link and status changes. Fix validation failures at the source; don't hand-edit generated SQL.

First rehearse against an isolated local D1 or approved staging database. The DB checks new/changed mappings against that database's actual `sports_event` evidence. Staging needing production-like mapping evidence must use an approved, isolated dataset; never populate production to make a check pass.

```sh
STATE=$(mktemp -d)
npx wrangler d1 migrations apply DB --local --persist-to "$STATE" --config wrangler.local.jsonc --env-file /dev/null
npx wrangler d1 execute DB --local --persist-to "$STATE" --config wrangler.local.jsonc --env-file /dev/null --file /path/to/publication.sql
```

After rehearsal, separate approval is required for production. Confirm account, target DB and deployed migration `0004_nfl_schedule.sql` under the normal [production runbook](production-deployment.md). Only then may the authorized DB operator use `npx wrangler d1 execute DB --remote --config wrangler.jsonc --env-file /dev/null --file /path/to/publication.sql` with the archived, approved artifact. This operation does not change format availability.

The statement atomically publishes all week rows or none. Production timestamps come from D1 at execution; replay publication uses the persisted contest clock. An exact retry is a no-op even after a later revision; a conflicting retry, skipped revision, identity change, or ambiguous link aborts without publishing any rows. Verify revision, timestamp, reviewer and stored counts with read-only D1 inspection before handing off:

```sql
-- Use the approved season year in place of :season_year.
SELECT revision, published_at, reference, reviewer, reason
FROM nfl_schedule_revision
WHERE source = 'reviewed' AND season_year = :season_year ORDER BY revision DESC;

SELECT week, COUNT(*) AS game_count, COUNT(kickoff) AS dated, COUNT(provider_event_id) AS mapped
FROM nfl_schedule_game_revision
WHERE source = 'reviewed' AND season_year = :season_year AND revision = :approved_revision
GROUP BY week ORDER BY week;
```

## Corrections, late mappings and recovery

- Issue the next reviewed **full** revision for flexes, newly dated games, postponements, cancellations, voids, or provider links. Keep game IDs, official weeks and designated teams unchanged. `lockAt` follows a reviewed pre-lock flex; once a prior deadline is reached (including equality), subsequent revisions retain that deadline. Provider kickoff changes alone do not set contest time; they report a conflict until the kickoff matches the reviewed schedule.
- Once a provider record exists, check its NFL league, kickoff, exact stored home/away orientation and ID against the schedule before adding the link. No market offers are needed. A second active ID at the same matchup and kickoff or a reused ID across games/seasons fails the import. A swapped-provider orientation fails rather than silently swapping results. Do not fuzzy-match team names or choose by team pair alone; the same teams can meet again. Resolve the upstream identity/spelling or leave the link unavailable.
- Remapping requires a reviewed reason, explicit replacement ID, and a previous provider row that is omitted and has no terminal history. An active, deleted or previously terminal row is not safe to remap automatically. Escalate ambiguous cases with the schedule and provider evidence; do not rewrite `sports_event` or delete historical revisions. A missing, conflicting or omitted observation alone is not a cancellation or a loss.
- Keep the review artifacts and normal D1 recovery sources. After a failed or uncertain write, query the revision and retry the exact artifact if needed. Restore to an isolated database first; compare the exact week sets and link history to retained artifacts. A validated publication never changes previously observed results or pool records. If locked downstream picks are involved, hold for audited review before applying a correction in the pool.

## Pool integration seam

`readPublishedNflWeek(db, { seasonYear, week, now, source?, revision? })` returns the exact regular-season set from the latest revision at trusted contest time, or `null` when unavailable. Use the default `reviewed` source in production; the loopback replay reads `replay` explicitly. Pass `revision` to recover the calendar at a pinned revision, still subject to the time fence. The read contains season/week/revision and review evidence, stable game/team IDs, schedule status, kickoff and retained lock deadline, provider mapping and observation state, and provider correction version when observed. A provider's status is separate from the official schedule status; use both appropriately. Key result evidence by **provider ID and correction version**, not the version alone. This is not historical provider point-in-time reconstruction: a newer provider observation is withheld when reading an earlier instant. Pool snapshots, result history, pick rules and downstream alarms belong to Phase 1C.
