# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Delegated by the operator: TypeScript end to end, deployed on Cloudflare. Use established libraries and Cloudflare services for authentication, signup, abuse prevention, persistence, and other standard web-app concerns. The selected implementation stack is React and Vite for the browser, Hono on Cloudflare Workers, D1 for global data, and a SQLite-backed Durable Object as the authoritative state machine for each pool.

## Users

The primary users are friends, coworkers, and other small private groups who want to compete throughout football season. Share pools paper-trade NFL and college-football wagers; NFL Survivor pools pick outright NFL winners. A user can hold one global account, belong to multiple pools, and create a pool as its commissioner.

A pool has exactly one commissioner. The commissioner plays as a normal member while controlling membership settings, season opening, corrections, and pool administration. Only Share pools issue shares.

## Product Purpose

Office Pool Reborn is a private football competition. Share recreates the appeal of OfficeFootballPool's former True Share format while adding straight moneylines, fixed-rule teasers, and versioned-rule parlays. NFL Survivor is a separate regular-season contest with one outright winner pick per week and no share accounting.

The product succeeds when a private group can create and join a reusable pool, run a complete season without spreadsheet bookkeeping, understand the changing value of its shares, place and settle wagers fairly, and review an auditable history afterward.

## Positioning

Unlike a pick'em pool, each member manages a virtual share position against a paper sportsbook. Winning wagers create shares, losing wagers destroy shares, and the common share price rises or falls with the pool's outstanding float. Commissioner-issued share orders execute at the current price without moving that price.

## Operating Context

Members check a shared odds board throughout football season, place whole-share straight wagers, parlays, or teasers before kickoff, and follow standings and revealed selections as games begin. NFL and NCAA football coexist in one season and may be mixed in a parlay or teaser. The season can run from a commissioner-selected opening through the Super Bowl.

Pool membership is private. A pool URL admits existing members directly and gives nonmembers a password join flow only while the commissioner has signups open. Share members join with zero shares and cannot wager until the commissioner issues shares. Survivor members do not need funding to enter.

## Capabilities and Constraints

- The product never takes payments, holds money, enables withdrawals, or represents virtual dollar values as redeemable funds.
- Pools have a permanent format and at most one active season. Signed-in users can create Share (default) or NFL Survivor pools and invite members before a season exists. Opening a Survivor season is a separate commissioner action requiring a verified Week 1 schedule before kickoff.
- `SURVIVOR_V1`: one entry per active member as of the first Week 1 kickoff. Pick one outright winner per week without reusing a team that advanced you. Edit until the selected game locks. Other members, including the commissioner, see picks only at the selected game's recorded kickoff. A loss, tie, or missed pick eliminates; a confirmed post-lock void advances without using the team. The entire week must resolve before a winner; a wipeout or multiple Week 18 survivors share first. Delays and disputes can require an audited commissioner resolution. Members can follow weekly picks and archived standings after elimination or closure.

Share pools retain these capabilities and constraints:
- Accounts exist independently of pools. Any account may create a pool for free in the first release. A future release may require a paid entitlement to activate a season; billing is not part of this release.
- Pools persist across separately archived seasons. Membership persists, but each season has independent share orders, balances, wagers, float, price, and results. At most one season is active.
- The commissioner opens a season. It closes after the Super Bowl is final and all wagers settle, or earlier if every outstanding share is lost.
- Members begin with zero shares. Only the commissioner issues shares, using a virtual-dollar or share-quantity order at the current share price. A season may define a default initial-order amount for commissioner convenience, but joining never issues it automatically.
- Straight wager markets are sides, totals, and moneylines. Sides and totals pay even money; moneylines use the accepted American price.
- Parlays support 2–6 NFL/NCAA spread, total, and moneyline legs under `PARLAY_2026_V1`. A game may contribute one spread or moneyline and one total; the paired total uses the published same-game adjustment. Pushes and voids remove a leg and reprice surviving legs from their accepted snapshots.
- Teasers support 6, 6.5, 7, 7.5, and 10 points under one system-wide ruleset with 2–6 legs; 10-point teasers require exactly three legs. Teasers may mix NFL/NCAA sides and totals; moneylines are ineligible. During testing the operator repriced the table in place under the unchanged ruleset ID (no teaser tickets existed at the time); after launch, teaser repricings ship under a new ruleset ID so accepted terms stay accepted.
- Betting weeks remain Tuesday–Monday, ending Monday night at midnight Pacific Time. New quotes and wagers open Tuesday at 10:00 a.m. Pacific Time; no new betting is accepted during the ten-hour gap. Pacific daylight-saving time is observed. Previously accepted quotes and placement results remain replayable, but replaying a quote does not bypass the placement window.
- Wager stakes are whole shares with a minimum of one. Fractional winnings and order remainders remain in balances and float but are not independently wagerable.
- Accepted lines and prices are immutable snapshots. Confirmed wagers cannot be canceled by a member. Administrative voids and regrades are reversing audit events, never edits or deletions.
- Unstarted selections are hidden from every human, including the commissioner. A teaser or parlay reveals each leg only when that leg starts.
- Pool data, standings, orders, and revealed selections are visible only to authenticated pool members.
- One system-wide canonical odds-source policy applies to every pool. The first provider is a documented odds API behind an adapter; undocumented public endpoints are not a launch dependency.

## Brand Commitments

The interface intentionally recalls a useful 2007-era football-pool website: direct, compact, table-oriented, and visibly made from simple CSS. It must not drift into a contemporary rounded-card dashboard. Rounded corners, drop shadows, glass effects, decorative gradients, and ornamental motion are excluded.

The historical OfficeFootballPool site is a behavioral and era reference, not a source of copied trademarks, logos, or claims of affiliation.

## Evidence on Hand

- The operator supplied a full historical wager ledger demonstrating straight, moneyline, parlay, teaser, push, and adjusted-teaser outcomes.
- Archived OfficeFootballPool Share Pool pages recovered through the Internet Archive describe Simple and True Share modes, configurable starting shares, sides/totals, pick hiding, and its compact table-based interaction model.
- The original service did not provide a verified canonical table for every requested teaser size. This product therefore publishes a transparent, versioned house table rather than claiming an industry-universal payout table.
- No product name, logo, customer claims, testimonials, or production odds-provider contract has been supplied. Future work must not fabricate them.

## Product Principles

1. **Accounting must explain itself.** Every share and price change traces to an immutable order or wager event.
2. **No privileged picks.** Administrative power never reveals a member's unstarted selection.
3. **Accepted terms stay accepted.** A locked line, moneyline, teaser ruleset, or parlay ruleset never changes after confirmation.
4. **Private-group simplicity.** Joining, funding, betting, and following standings should remain understandable without sportsbook expertise.
5. **Period character, current reliability.** The interface may look like 2007, but security, accessibility, responsiveness, testing, and operational behavior must be contemporary.

## Accessibility & Inclusion

The web interface must meet WCAG 2.2 AA for keyboard access, focus visibility, semantic tables and forms, contrast, error identification, and non-color status cues. Dense desktop tables must remain usable on small screens without hiding required information.
