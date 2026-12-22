# Desk

A fixed-income desk for Morpho Midnight that trades on paper. It records the venue's public history,
backtests a lending strategy against it, and runs the same strategy against live books with simulated
fills.

The desk holds no key, signs nothing, and sends nothing onchain.

## The strategy

The desk trades USDC loans on Base and keeps idle cash in Morpho Blue. It earns in two ways:

- **Lend above Blue.** Borrowers accept fixed rates above what Blue pays lenders. The desk quotes
  `improvementTicks` better than the best rival, but never below Blue's expected yield plus `termPremium` and
  `lendingEdge`.
- **Resell below it.** Some lenders buy loans at rates under the desk's own. It offers every loan it
  holds, never above Blue's expected yield plus `termPremium` minus `resaleEdge`.

`src/domain/strategy.ts` holds the whole decision as a pure function from what the desk sees to the
offers it wants. `DeskConfig` documents each setting.

## Commands

Run these in `tools/desk`. Behind an HTTP proxy, Node also needs `NODE_USE_ENV_PROXY=1`, which the
`desk` script sets.

```sh
bun run desk collect data
bun run desk backtest data --from 2026-11-01 --to 2026-12-22 --set lendingEdge=0.01
bun run desk paper paper-state --capital 10000
```

- `collect` downloads every Market, take, and offer from the public API. It takes about ten minutes.
- `backtest` prints the return beside what Blue alone would have paid.
- `paper` reads the market every five minutes until stopped, and requotes at most every four hours. It saves its state after each decision and
  resumes from it. `journal.ndjson` keeps each book, take, and offer it saw.

## How a backtest decides a fill

A recorded take counts as won only when the desk's price was strictly better, by at least a tick, than
the offer that was taken. The desk then gets `fillShare` of it at its own price. New offers wait
`latency` seconds before anyone can take them.

The API doesn't record everything, so parts of the past are inferred:

- **When an offer was cancelled.** The API says that it was, not when. The replay ends it when its
  maker next publishes on that side of that Market, or after an hour.
- **Whether a maker could pay.** The API calls an offer active even when its maker's wallet is empty.
  A take at a worse price shows that the better offer couldn't be taken, so the replay hides that
  maker until its next fill.
- **Who else was there.** Makers that never traded are missing.

A backtest also can't show how rivals would have answered the desk's quotes, and that matters more
than any setting: much of the profit comes from undercutting one active market maker. Read a result
only beside the same period with `rivalTicks`, `rivalReaction`, and `fillShare` made harsher. Paper
trading has the same limit, but it reads real books.
