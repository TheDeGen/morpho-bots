# Roller

A best-effort rescue for Midnight borrowers who opted in to Blue fallback rolling. From a configured
lead before a market matures until maturity, it calls `BlueFallbackRolling.roll` for every opted-in position that still
has debt, moving the debt and collateral into the configured Blue Market so the position is not
liquidated at maturity. It pays its own gas and earns nothing.

Another caller, such as a borrower's own roller, may roll a position first; this bot rolls what is
left. Hours ahead it warns operators of every opted-in position still holding debt at or above the floor, and after each maturity it reports
what was opted in, what other callers rolled, what it rolled, and what was left with debt.

## What it does

- **Configs.** Every few minutes it rescans each configured deployment's `SetConfig` logs, filtered
  by the configured Blue Markets, from the deployment block to the kernel's head, and keeps the
  latest `enabled` per `(deployment, user, configId)`. A scan is complete or failed, never partial.
  It keys the result by Midnight Market: every market the Morpho API lists (`/v0/midnight/markets?listed=true`)
  and Midnight created that a config was ever enabled for, with its maturity from the chain and the configs enabled for it now, so a new monthly
  market needs no config change. A market drops out 24 hours after its maturity, once its reports'
  catch-up window has passed. Anyone can create a Midnight Market and name it in configs, so an
  unlisted one is never read. A failed listing read serves the last good one for up to 10 minutes,
  then fails the configs read rather than shrink scope. An instance given `ROLLING_BORROWERS` keeps
  only those borrowers' `SetConfig`s, so its markets, positions, rolls and reports cover them alone.
- **Positions.** At each kernel head, for markets within the lead (plus five minutes either side),
  one lens call pinned to the head reads each opted-in position, through one config per position
  per deployment and Blue Market (the open one with the lowest incentive now, so spam configs add no reads): `isConfig`, the deployment's
  Midnight and Blue authorizations, debt, collateral, `liquidationLocked`, the market structs, and the Blue Market's liquidity. Outside the lead it reads
  nothing. It keeps each reading with the block's time zeroed, as the read's basis carries it, and with
  Blue's liquidity cut to whether Blue can lend the roll at that read (`steadyReading`), so the journal records a
  reading again only when a decision on it could change.
- **Rolls.** A position is rollable when it is within the lead, has debt at or above the floor, an enabled config whose window covers the
  block on a deployment the borrower has authorized on Midnight and Blue, a single activated collateral matching the Blue Market's, is not locked, and Blue can
  lend the debt plus the caller's incentive, as `roll` borrows it (`decideRollable`). Each rollable position gets one `roll` of its whole debt,
  largest first, through the kernel. The act holds no later than maturity, or the config's `end` if earlier: the kernel signs nothing
  for it after that, though a roll already sent may still land. A revert backs the position off.
- **Screening.** Before simulating a roll, the bot screens its borrower. A borrower on the
  configured blocklist (`INCIDENT_BLOCKLIST`) is blocked outright; otherwise Hypernative's Screen
  Address API decides under the configured screener policy (`HYPERNATIVE_POLICY_ID`), and whenever
  it gives no verdict the Chainalysis sanctions oracle on Ethereum mainnet does. A verdict is valid for five minutes from its screen and reused until a minute is left,
  and a roll it approves is signed no later than that; a screen where neither source answers is
  never reused. A blocked borrower backs off as `screened_out`, even when the block lands while a
  roll for them prepares on an earlier approval, and one without a verdict as `screening_unknown`,
  so nothing is signed for them; a blocked borrower's position becomes liquidatable at maturity. The
  kernel bids a sent roll up without screening again, but signs no bid for it past its approval's
  expiry: a roll still pending then is raced by a cancellation, and the position is screened afresh.
  Preparations start largest first, but a roll whose screen answers sooner, from the cache for one,
  can sign first and take liquidity a larger one needed.
- **Reports.** Per market, each read at a named block so a rerun reports the same thing:
  `rolling.warn` at maturity − `ROLLING_WARN_MINUTES`, `rolling.engaged` at maturity −
  `ROLLING_LEAD_MINUTES`, `rolling.page` at the last block before maturity − `ROLLING_PAGE_MINUTES`
  (the attempt deadline, for an alert to hang off; at 0 it reads the residual's block),
  `rolling.residual` at the last block before maturity, and `rolling.summary` once that block is
  final. Each reads the
  positions opted in as of its own block, whether or not a config's window covers it, through one
  config per position, rescanning `SetConfig` to that block, so a disable after
  the report point never drops a borrower or a market from it. A market with no config enabled at
  that block gets only its page and its summary, so a missing page always means a gap. The summary adds the rolls the
  Morpho API indexes up to maturity, by us and by other callers. A start runs every report whose
  point fell in the last 24 hours. Past-block reads need an archive RPC.
- **Capacity.** Once per maturity, at the warning's block, it reads every position of the markets
  maturing then through each route a roll could take: per Blue Market and deployment, the dearest
  config whose window overlaps the lead. Each position still with debt at or above the floor
  counts against every Blue Market it has a route into that is enabled, authorized and takes its
  collateral and lends its loan token, at the highest incentive of any such route there, since its
  roll may land in any of them. Per Blue Market the read reached, it compares that demand with the
  market's liquidity at the same block: an upper bound on what rolls could borrow there, which
  counts a position with routes into two Blue Markets in both.

## Architecture

One graph on the bot framework (`framework/`).
`graph.ts` declares it, `run.ts` wires its reads and kernel and starts it, `kernel.ts` loads the key and builds the kernel,
`sources.ts` reads configs and positions, `screening.ts` screens borrowers, `prepare.ts` encodes and
simulates a roll, `report.ts` writes the per-position log and `maturity-reports.ts` the per-market
reports. Around them:

- `discovery/configs.ts` — the `SetConfig` rescan; `discovery/morpho-api.ts` — indexed rolls for
  the summary.
- `positions.ts` — the positions lens, written inline with `@morpho-org/viem-dlc/solidity`, and the
  read that calls it. `generate:lenses` compiles the lens into the gitignored registry in `generated/`.
- `rollable.ts` and `roll.ts` — the pure decision and the act it builds.
- `validator.ts` — the kernel validator: a zero-value canonical `roll` to a configured deployment,
  into a configured Blue Market, confirmed by its `Roll` log.

| Node                 | What it holds                                                               |
| -------------------- | --------------------------------------------------------------------------- |
| `configs`            | Each market opted into until 24h past maturity, with its enabled configs    |
| `positions`          | Each position's lens readings at the head, from the `lens` source           |
| `positions.rollable` | The kernel fact: the roll a position wants, without liquidity or timestamps |
| `rolls`              | The task family: one `roll` task per rollable position                      |
| `reports.*`          | The report clock, schedule and runner                                       |

Each journal file's header records the run id that names the run's intents, and the settings the
bot built its graph from (`src/settings.ts`), kernel bounds included but never a key or a
credential. With the build that wrote it, the file alone rebuilds that graph and replays the run
(`src/replay.ts`).

## Configuration

Env vars; the bot refuses to start on a missing required var, an unknown chain or a malformed value.
The three schedule vars are whole minutes, at most a day, with page < lead < warn: for example,
`ROLLING_LEAD_MINUTES=360` rolls from six hours before maturity, `ROLLING_WARN_MINUTES=420` warns an
hour before that, and `ROLLING_PAGE_MINUTES=120` reads the attempt deadline two hours before
maturity. Change the three together: a lead of `60` with a page of `120` refuses to start. A longer
lead costs the journal little: a positions read that moved nothing a decision rests on journals a
step of about half a kilobyte, and each position about 1.3 KB again when its stored reading
changes, such as its debt, config, authorization or lock, or whether Blue can lend its roll. Most of
the journal is the kernel's per-head record. Watch the journal growth `process.health` reports
(`journalAppendedBytes`) after you lengthen the lead.

| Var                                                       | Required | Default                  | Purpose                                                                                                                                                                                                                                             |
| --------------------------------------------------------- | -------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHAIN_ID`                                                | yes      | —                        | `8453` (Base) or `1` (Ethereum mainnet); see [Chains](#chains)                                                                                                                                                                                      |
| `RPC_URL`                                                 | cond.    | —                        | Reads, simulation and sends; required unless [`RPC_PROVIDERS`](../../packages/kit/RPC-SOURCES.md) selects named sources. The source must retain the reports' past blocks and serve `eth_getLogs` over 100,000-block ranges for the `SetConfig` scan |
| `RPC_URL_FALLBACK`                                        | no       | —                        | viem-dlc `failover` endpoint                                                                                                                                                                                                                        |
| `ROLLING_DEPLOYMENTS`                                     | yes      | —                        | `address:codeHash,…`: the `BlueFallbackRolling` deployments to scan and call, each with the `keccak256` of its runtime code                                                                                                                         |
| `ROLLING_BLUE_MARKETS`                                    | yes      | —                        | Comma-separated Blue Market ids a roll may land in. Configure one: the bot does not fall back past a Blue Market whose health check reverts inside `roll`                                                                                           |
| `ROLLING_BORROWERS`                                       | no       | —                        | Comma-separated borrower addresses, checksummed or lowercase. When set, the bot reads, rolls and reports on these borrowers only; set but empty, it refuses to start                                                                                |
| `ROLLING_LEAD_MINUTES`                                    | yes      | —                        | Minutes before maturity rolling starts                                                                                                                                                                                                              |
| `ROLLING_WARN_MINUTES`                                    | yes      | —                        | Minutes before maturity `rolling.warn` reads; above the lead                                                                                                                                                                                        |
| `ROLLING_MIN_DEBT`                                        | yes      | —                        | The smallest debt rolled, in whole units of the loan token as a decimal: `1` is 1 USDC, `0` rolls any debt                                                                                                                                          |
| `ROLLING_PAGE_MINUTES`                                    | yes      | —                        | Minutes before maturity `rolling.page` reads; below the lead, `0` for the residual's block                                                                                                                                                          |
| `ROLLER_PRIVATE_KEY`                                      | yes      | —                        | The rolling EOA's key (`0x` + 32-byte hex)                                                                                                                                                                                                          |
| `MORPHO_API_URL`                                          | no       | `https://api.morpho.org` | The Morpho API the market listing and the summary's rolls come from (https only)                                                                                                                                                                    |
| `MORPHO_API_KEY`                                          | no       | —                        | Sent as `x-api-key`                                                                                                                                                                                                                                 |
| `HYPERNATIVE_CLIENT_ID` / `HYPERNATIVE_CLIENT_SECRET`     | yes      | —                        | Hypernative's API key; from the runtime secret only                                                                                                                                                                                                 |
| `HYPERNATIVE_POLICY_ID`                                   | yes      | —                        | The Hypernative screener policy screens run under, a UUID; from the runtime secret only                                                                                                                                                             |
| `INCIDENT_BLOCKLIST`                                      | yes      | —                        | Comma-separated addresses, checksummed or lowercase, at least one, blocked before Hypernative is asked; from the runtime secret only                                                                                                                |
| `MAINNET_RPC_URL`                                         | yes      | —                        | An https Ethereum mainnet endpoint the sanctions oracle is read through, on every chain; from the runtime secret only                                                                                                                               |
| `LOG_LEVEL`                                               | no       | `info`                   | `debug`, `info`, `warn` or `error`                                                                                                                                                                                                                  |
| `BETTERSTACK_SOURCE_TOKEN` / `BETTERSTACK_INGESTING_HOST` | no       | —                        | Ship structured logs to BetterStack; inert unless both are set                                                                                                                                                                                      |
| `BETTERSTACK_HEARTBEAT_URL`                               | no       | —                        | Heartbeat monitor                                                                                                                                                                                                                                   |
| `CPU_PROFILE`                                             | no       | —                        | `on` adds a 10 s CPU profile, logged as `process.profile`, every 15 min and on a 200 ms loop stall; `process.health` logs every minute regardless                                                                                                   |

The bot also reads the kernel settings, all required but the last: `MAX_FEE_GWEI`, `MAX_SPEND_ETH`,
`MAX_GAS_LIMIT`, `FINALITY_<CHAIN_ID>`, `KERNEL_ENROLLMENT`, `KERNEL_STATE_DIR`,
`JOURNAL_RUN_CAP_BYTES`, `BUILD_REVISION`, `BUILD_IMAGE_TAG` and `MAX_DEPLOYLESS_BATCH_SIZE`.
[Settings](../../framework/kernel/OPERATING.md#settings) describes each. A roll's L1 data fee comes
out of `MAX_SPEND_ETH`. The chart sets `KERNEL_STATE_DIR` and `JOURNAL_RUN_CAP_BYTES` itself
([On Kubernetes](../../framework/kernel/OPERATING.md#on-kubernetes)).

At startup the bot refuses a primary or fallback RPC that answers with another chain than `CHAIN_ID`,
and logs which as `rpc.chain_mismatch`. URL mode identifies them as `RPC_URL` and
`RPC_URL_FALLBACK`; named mode uses position/provider labels such as `primary:alchemy` and
`fallback:erpc`. An endpoint that does not answer within 5 s is logged as `rpc.chain_unchecked`: the
bot refuses to start without the primary, the only endpoint it sends through, and leaves an
unanswering fallback out of the run until the next start, so it never reads through an endpoint it
could not check. It also checks that `MAINNET_RPC_URL` serves
Ethereum mainnet and that the sanctions oracle holds code there. An endpoint it cannot reach does not
stop it, so an outage of that endpoint alone never keeps the kernel from starting: it logs
`screening.oracle_unchecked` at error and checks the endpoint again before the oracle's first read.
A mistyped host shows up the same way, and only that error says so until Hypernative fails and the
oracle is needed. It also checks that each deployment's runtime code hashes to its configured
`codeHash` and that its `MIDNIGHT()` and `BLUE()` are this chain's, and that Blue knows each
configured market. For a nonzero `ROLLING_MIN_DEBT` it reads each configured Blue Market loan
token's `decimals` to convert it, refusing a floor finer than the token. It then finds the block
each deployment's code appeared at, by binary search over `getCode` (an archive read), and starts
the `SetConfig` scan there; if it cannot, it refuses to start. It refuses to start, too, on a chain
where the deterministic deployment proxy (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) has no code:
the positions lens is created through it inside every read. [Chains](#chains) lists each chain's
deployment and hash; to pin another, hash its code at the latest block:

```sh
cast keccak "$(cast code <address> --rpc-url "$RPC_URL")"
```

The bot signs nothing outside the lead before a maturity, so running it early is its own
detection run: the warnings and reports show what it would roll before it rolls anything.

### Chains

One instance runs per chain. `CHAIN_ID` takes the chain's Midnight and Blue from the address
registry `@morpho-org/blue-sdk` re-exports, and block counts come from kit's block time per chain.

|                                                 | Base (`8453`)                                                        | Ethereum mainnet (`1`)                                               |
| ----------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Midnight                                        | `0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A`                         | `0x471686c42792F93528B000beF54bC10E3aa2045f`                         |
| Blue                                            | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`                         | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`                         |
| `BlueFallbackRolling`                           | `0x7bfa8207b818cc0e23a7abdcbe56572fabca831f`, from block 50,830,304  | `0x6910E21c20a09BB3a2026a24585aF1E63d769fe6`, from block 25,897,717  |
| Its runtime code hash                           | `0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847` | `0xb1a9dd5188a183fc27ca1f13acd8313fea0db0287cc2704c11238eaa912675a7` |
| Kernel reorg window                             | 3,000 blocks (10 minutes)                                            | 128 blocks (about 26 minutes)                                        |
| A position's backoff, first to longest          | 20 to 320 blocks                                                     | 1 to 6 blocks                                                        |
| L1 data fee, which comes out of `MAX_SPEND_ETH` | Charged beside gas                                                   | None                                                                 |

### Kernel state

The [operating guide](../../framework/kernel/OPERATING.md) covers enrollment, the ledger and
journal, the reorg window and stopping; [Chains](#chains) has each chain's reorg window, and the bot
exports `replayGraph`, so its journal replays. After an `account already has a ledger` refusal, confirm the ledger is the
rolling EOA's before you set `enrolled`.

## Logs

- `roll.sent`, `roll.skipped` with a `reason` from `decideRollable` (logged when a position's reason
  changes: `unread`, `outside_lead`, `no_debt`, `below_floor`, `config_disabled`, `window_closed`, `unauthorized`,
  `no_collateral`, `multi_collateral`, `collateral_mismatch`, `loan_mismatch`, `locked`,
  `blue_illiquid`), `roll.simulate_revert`, `roll.gas_unaffordable`, `roll.not_sent`.
- `rpc.chain_mismatch` and `rpc.chain_unchecked` at startup, with the endpoint's URL setting in URL
  mode or its position/provider in named mode.
- `screening.verdict` for each screen: `user`, `verdict` (`approved` or `blocked`) and `source`
  (`blocklist`, `hypernative` or `oracle`), at info, or at warn for a block. When the oracle decided it also
  names why Hypernative gave no verdict, as `hypernative` (`auth`, `policy`, `status`,
  `unreadable`, `timeout` or `network`) and its HTTP `status`, at warn for an outage the oracle
  covers and at error for a rejected key, another policy or an unexpected status.
  `screening.unknown`, at error, when neither source answered: `user`, the Hypernative
  failure and `status`, and the oracle's failure code as `oracle`. No screening log carries a
  credential, a URL or a response body.
- `signer.balance` on a fixed block cadence.
- `source.read` (with each scan's duration), `configs.read` (with `events`, every matching `SetConfig`
  the scan replayed, so config churn shows even when few stay enabled), `configs.read_failed`,
  `positions.read_failed`.
- `configs.market`, one per in-scope market on every configs read (about every 3 minutes): `midnightId`,
  `maturity`, `users` (distinct opted-in users) and `configs`. This is the series to chart; see
  [Accepted risk](#accepted-risk-opt-in-spam).
- `rolling.warn`, `rolling.engaged`, `rolling.page`, `rolling.residual`, `rolling.summary`, and
  `rolling.report_failed` with the report's `kind` whenever one cannot read; it retries every 30
  seconds. `rolling.warn`, `rolling.page` and `rolling.residual` log at warn, with each position,
  while any position still has debt the floor does not exclude or went unread. Reports count the
  positions opted in, those still with debt the floor does not exclude (`withDebt`, with their
  `debt`, keeping a position whose loan token no configured Blue Market lends) and those it excludes
  (`belowFloor`), by the floor the bot runs with now, even in a catch-up. The summary adds our and
  "other callers'" rolls up to maturity, since the chain does not say who runs a keeper. A report
  runs only for a market the configs source holds, so after a start whose configs reads keep
  failing the gap shows as `configs.read_failed`: an alert on missing coverage needs both.
- `rolling.capacity`, once per maturity and destination Blue Market: `midnightIds`, `blueId`,
  `positions`, `demand` (debt plus incentives), `liquidity`, `shortfall` and `unread` (positions with a
  route the read missed); at warn when `shortfall` or `unread` is above zero, and alone, with only
  `unread`, when the read reached no Blue Market. A market that joins the maturity later reruns it. A capacity check that cannot read
  logs `rolling.report_failed` with `kind: capacity` and its `maturity`.
- The kernel's `tx.*` and the task family's `act.*` and `backoff.*` events.

## Accepted risk: opt-in spam

Anyone can call `setConfig` for themselves against a listed market without holding a position. Listing
and the one-config-per-position reduction bound what a single account adds, but thousands of funded
accounts each adding one config would grow the per-head lens read until positions facts expire before
the read lands, suppressing rolls in the lead. We accept that: the bot is a last resort that earns
nothing, a griefer pays per account, and a jump in `users` on `configs.market` shows hours ahead,
alongside `rolling.warn`. Filtering to actual borrowers before the read is the follow-up if that
changes.

## Running locally

```sh
export CHAIN_ID=8453 RPC_URL=https://…
export ROLLING_DEPLOYMENTS=0x7bfa8207b818cc0e23a7abdcbe56572fabca831f:0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847
export ROLLING_BLUE_MARKETS=0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836
export ROLLING_LEAD_MINUTES=360 ROLLING_WARN_MINUTES=420 ROLLING_PAGE_MINUTES=120 ROLLING_MIN_DEBT=0
export ROLLER_PRIVATE_KEY=0x… MAX_FEE_GWEI=… MAX_SPEND_ETH=… MAX_GAS_LIMIT=… FINALITY_8453=safe
export KERNEL_STATE_DIR=… KERNEL_ENROLLMENT=enrolling JOURNAL_RUN_CAP_BYTES=…
export HYPERNATIVE_CLIENT_ID=… HYPERNATIVE_CLIENT_SECRET=… HYPERNATIVE_POLICY_ID=… INCIDENT_BLOCKLIST=0x…
export MAINNET_RPC_URL=https://…
export BUILD_REVISION=… BUILD_IMAGE_TAG=…
bun run --cwd bots/roller start
```

`prestart` builds the bot and its workspace dependencies, so `start` runs the bundle.

## Testing

```sh
bunx vitest run --project roller
```

`test/helm/` renders the chart with `helm template`, so it needs Helm on `PATH`.

`test/scenario/` runs the graph over a fake kernel chain and an injected clock: nothing before
the lead, rolls in it (three hours before maturity under a six-hour lead too), source expiry, the
maturity cutoff, a disable before signing, a position rolled by someone else, an illiquid Blue Market, a borrower
opting in inside the lead, restarts before and during the lead, a blocked borrower and one without a
verdict.
`test/screening.test.ts` screens over a fake Hypernative and oracle, with no live call.
`test/positions.anvil.test.ts` runs the lens through viem-dlc's envelope
on a local anvil against the fixtures in `test/fixtures/`: an input it cannot read is an invalid row
beside the others, and an element that runs out of gas fails the whole read. `build` and `typecheck`
regenerate the lens registry first; after editing the lens or a `.sol` file it reads, run
`bun run generate:lenses` before running the tests on their own.

`test/fork/rehearsal.test.ts` rehearses a real maturity. It forks Base at a fixed block from Nov 13 with anvil
(v1.10.1, as CI installs it), warps to 14:15 UTC on Nov 27, 15 minutes into a one-hour lead, and runs the bot against the fork with a
fresh funded key. Its cohort comes from the chain, not from the bot's logic: every user with an
enabled `SetConfig` into the Nov 27 market whose `roll` of its current debt simulates from a fresh
caller must get a `Roll` from the bot's account and end with no Midnight debt; positions whose roll
reverts are printed with the revert. A second case runs one roll at a time, stops once the first
lands with debt still left, restarts, and checks the restarted run rolls the rest. It needs an archive endpoint:

```sh
RPC_URL_8453=https://… bunx vitest run --project roller test/fork
```
