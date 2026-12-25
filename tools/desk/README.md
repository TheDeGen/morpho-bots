# Desk

A fixed-income desk for Morpho Midnight that trades on paper. It records the venue's public history,
backtests a lending strategy against it, and runs the same strategy against live books with simulated
fills.

The desk holds no key, signs nothing, and sends nothing onchain. [PILOT.md](./PILOT.md) describes the
separate, optional step to real money.

## The strategy

The desk trades USDC loans on Base and keeps idle cash in Morpho Blue. It earns in three ways:

- **Lend above Blue.** Borrowers accept fixed rates above what Blue pays lenders. The desk quotes
  `improvementTicks` better than the best rival, but never below Blue's expected yield plus `termPremium` and
  `lendingEdge`.
- **Resell below it.** Some lenders buy loans at rates under the desk's own. It offers every loan it
  holds, never above Blue's expected yield plus `termPremium` minus `resaleEdge`.

- **Redeem early.** Some borrowers repay before maturity, and their cash then waits in the Market for
  any lender there to redeem a loan at par. Where at least `maximumOffer` waits, the desk lowers its
  `lendingEdge` to `coveredEdge` and redeems at once.

All its lending offers are one Midnight group and share one size. It remembers recent takes in each Market, and lends more cheaply where loans have been reselling well.

[`strategy.ts`](../../packages/fixed-income/src/strategy.ts) holds the whole decision as a pure function from what the desk sees to the
offers it wants. `DeskConfig` documents each setting, and [RESULTS.md](./RESULTS.md) what each was worth.

## Commands

Run these in `tools/desk`. Behind an HTTP proxy, Node also needs `NODE_USE_ENV_PROXY=1`, which the
`desk` script sets.

```sh
bun run desk collect data
bun run desk backtest data --from 2026-11-01 --to 2026-12-22 --set lendingEdge=0.01
bun run desk evaluate data --from 2026-07-20 --to 2026-12-22 --set lendingEdge=0.01
bun run desk calibrate data
bun run desk scan
bun run desk pilot YOUR_ADDRESS --capital 100
bun run desk paper paper-state --capital 10000
```

- `collect` downloads every Market, take, and offer from the public API. It takes about ten minutes.
- `backtest` prints the return beside what Blue alone would have paid.
- `paper` reads the market every five minutes until stopped, works out new prices every four hours, and
  refills an offer that is nearly used up in between. It saves its state after each round and resumes
  from it. A `journal-DATE.ndjson.gz` for each day keeps every book, take, and publication it saw;
  `zcat` reads it.
- `status` compares one or more paper desks with what Blue alone would have paid.
- `evaluate` compares a strategy with the `baseline` on two-week periods, under each rival case.
- `scan` looks through every book on every chain for offers worth taking now. It takes nothing.
- `pilot` prints a configuration for trading the strategy with real money through the quoter, for at
  most 1,000 USDC. [PILOT.md](./PILOT.md) says how to run it and what it can lose, and
  [READINESS.md](./READINESS.md) what to check first.
- `calibrate` measures how much flow the best offer wins and how often beaten makers answer.

`--rivals` sets how rivals treat the desk, from `passive` through `measured`, the default, and `active`
to `cautious`. `RIVALS` in `src/backtest/engine.ts` defines each case, and [RESULTS.md](./RESULTS.md)
says what they rest on. `--strategy` chooses between `demand`, the default, and `baseline`, the desk's
first version. `--set` changes one setting of either.

## Run it on a server

The desk needs a Linux server with 1 GB of memory, 5 GB of disk, and Docker with its Compose plugin.
It needs no key, no account, and no open port. From a clone of this repository:

```sh
cd tools/desk
docker compose up -d --build
```

This starts three desks on the same live market: `normal`, `cautious`, and `baseline`, which runs the
first strategy for comparison. All restart by themselves after a crash or a reboot. To see how they are doing:

```sh
docker compose run --rm normal status /state/normal /state/cautious /state/baseline
```

`won` in the status is the desk's share of everything taken in Markets where it had an offer, and
`Rate risk` what its loans would lose if every rate rose by one point.

To update, pull and run `docker compose up -d --build` again; the desks carry on from their saved
state. `docker compose down` stops them and keeps that state. Adding `-v` erases it. To copy the state
and journals out:

```sh
docker compose cp normal:/state ./desk-state
```

## How a backtest decides a fill

A recorded take counts as won only when the desk's price was strictly better, by at least a tick, than
the offer that was taken. The desk then gets most of it at its own price, less the longer it has held
the best price, since rivals may have answered by then. New offers wait `latency` seconds before
anyone can take them.

The API doesn't record everything, so parts of the past are inferred:

- **When an offer was cancelled.** The API says that it was, not when. The replay ends it when its
  maker next publishes on that side of that Market, or after an hour.
- **Whether a maker could pay.** The API calls an offer active even when its maker's wallet is empty.
  A take at a worse price shows that the better offer couldn't be taken, so the replay hides that
  maker until its next fill.
- **Who else was there.** Makers that never traded are missing.

A backtest also can't show how rivals would have answered the desk's quotes, and that matters more
than any setting: much of the profit comes from undercutting one active market maker. Read a result
only beside the same period with `--rivals cautious`.

Paper trading shares that limit. It reads real books and real takes, so it needs none of the
inferences above, but rivals can't see its offers and so never answer them. The `normal` and `cautious` desks
bracket the answer; only [real offers](./PILOT.md) would settle it. Paper trading also doesn't model bad debt.
