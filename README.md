# Midnight desk

A market maker for [Morpho Midnight](https://docs.morpho.org), the fixed-rate lending market. It
trades USDC loans on Base from both sides: it lends to borrowers at a fixed rate, then sells the loans
to lenders who accept less. It keeps idle cash in Morpho Blue.

**It is experimental, and every result here comes from backtests and paper trading.** Nothing in this
repository trades real money until you create a wallet and start the pilot yourself.

## Where things are

| Path                                              | What it is                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------------------------- |
| [tools/desk](./tools/desk/)                       | Records the market, backtests the strategy, and trades it on paper               |
| [packages/fixed-income](./packages/fixed-income/) | The strategy itself, pricing math, and market data; the desk and quoter share it |
| [bots/quoter](./bots/quoter/)                     | Publishes real offers. Holds the key, and only runs when you start it            |
| [framework](./framework/)                         | Signing and safety checks under the quoter                                       |
| [packages](./packages/)                           | Shared libraries under the quoter                                                |

## Start here

- **See it trade on paper:** [run the desk on a server](./tools/desk/README.md#run-it-on-a-server). It
  needs no key and no money.
- **See how it did:** [RESULTS.md](./tools/desk/RESULTS.md), with what was tried and dropped.
- **Trade real money, at most 1,000 USDC:** [PILOT.md](./tools/desk/PILOT.md), with what it can lose.

## Development

```sh
nvm use               # Node 24.24.0 (see .nvmrc)
curl -fsSL https://bun.com/install | bash -s "bun-v1.4.5"  # pinned by package.json#packageManager
brew install gitleaks  # the pre-commit hook scans staged changes for secrets
bun install --ignore-scripts && node .github/actions/setup/check-install.mjs --prepare
bun run build

bun run lint        # oxlint plus the JavaScript, Markdown and spec-citation checks
bun run format      # oxfmt
bun run --filter '*' typecheck
bun run knip        # dead-code detection
bun run test
```

The install command skips packages' install scripts, checks the Node version and that no dependency
adds an unreviewed script, then sets up Git hooks.

The suites under `bots/quoter/test/e2e/` run against a copy of Base, so they need `anvil` on `PATH` and
`RPC_URL_8453` set to an archive endpoint. To run the rest:
`bunx vitest run --exclude '**/test/e2e/**'`.

[docs/CONVENTIONS.md](./docs/CONVENTIONS.md) covers code organization and style.

## Origin

This is a fork of [morpho-org/morpho-bots](https://github.com/morpho-org/morpho-bots), cut down to its
Midnight quoter and the framework under it. The other bots are in that repository, and in this one's
history up to commit `deb7995`.

[Apache-2.0](./LICENSE) © 2026 Morpho Association
