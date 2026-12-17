# Architecture

## Authoritative boundaries

Office Pool Reborn uses a Cloudflare Worker as the HTTP boundary, D1 for global identity and provider data, and one SQLite Durable Object per pool for authoritative membership, administration, and format-specific Share accounting or Survivor picks and standings. Browser reads and commands enter through Worker routes; the Pool Durable Object repeats authorization and serializes state-changing commands.

D1 projections are discoverability aids only. They never authorize a wager, calculate a balance, or settle a ticket. A delayed projection cannot weaken the Durable Object boundary.

## Browser application

The React application is served as Worker assets. `src/web/api.ts` owns typed browser transport and concise server-error presentation. Route pages request authoritative pool views and render compact, semantic tables. `Layout` derives its ribbon from the server session and leaves authentication controls absent while the session is unresolved, avoiding a logged-out flash during navigation.

Share's HTTP read contracts remain unchanged. The pool gate returns the format only to active members; shared pool pages dispatch from that authorized read, and the Survivor ribbon and commissioner controls use the separate authorized Survivor view. The Home projection does not authorize routing or controls. After session verification the creation form offers Share (default) and NFL Survivor without a separate options request. Pool creation and joining do not require an active season or a published calendar. Only the commissioner can open a season.

## NFL Survivor

A pool's format is permanent. Each Survivor season pins an NFL year and `SURVIVOR_V1`. The reviewed D1 calendar (regular season, exact official game sets, stable franchise/game IDs and recorded remaps) is independent of lines; PoolDO retains each bound slate and reached lock as it observes calendar/results evidence. The DO owns the roster freeze, expected-revision and idempotency checks, server-time locks, result/grade history, held reviews and final standings. Alarms advance the contest without browser traffic. The latest closed season may receive audited review until the next season opens; archives are otherwise read-only.

Survivor member and commissioner week views share one recorded-kickoff reveal policy with the archive and redacted JSON export. Only a weekly read for the owner also includes their saved selection and revision. Never merge that data into a revealed-picks table. No pick/revision data enters the discovery projection. Service-only encrypted infrastructure exports deliberately retain all stored authority, including unrevealed picks and command replay state; they are not member reports or a cross-store restore path.

## Odds and settlement

Odds ingestion writes normalized events and offers to D1. The current board includes only scheduled events that have not started. Wager quotes are rechecked against D1 immediately before Durable Object placement. Pool alarms poll provider result versions and settle immutable ticket snapshots; browser routes cannot invoke settlement.

## Share accounting

Shares and virtual value use integer micros and BigInt arithmetic. The ledger is append-only; cached account and season values are transactionally maintained projections. Share orders and wager settlement are reversible only by explicit audited follow-up commands.

## Integrations

Better Auth owns account credentials and sessions. Resend is behind an email-sender boundary; no browser code handles secrets. Cloudflare Queues deliver post-commit projection work. Turnstile protects public mutation paths in production; local-only controls are not registered in production.
