# Protocol validators: specification

Status: the specification of `@repo/validators`, the protocol validators a bot hands its kernel. It
implements the validator contract in [kernel SPEC §9.1](../kernel/SPEC.md#91-contract) and adds
nothing to it. A validator is the funds boundary: the kernel signs only what one reads as allowed,
and the kernel SPEC notes that no kernel check catches a validator that reads too little. Each
section below is that validator's whole claim.

- [`src/`](./src) holds one module per validator. Where this document and the code disagree, one of
  them is wrong, and either way it is a bug.
- [`test/`](./test) holds the conformance tests. `test/readings/*.json` pins every recorded case's
  reading under the validator's `id@version`. Re-record a case only with a version bump
  (`RECORD_READINGS=1` adds a version or case and never rewrites one).
- Run them with `bun run --cwd framework/validators test` and
  `bun run --cwd framework/validators typecheck`.
- The [framework glossary](../kernel/GLOSSARY.md) defines the terms the framework's packages share.

## 1. What every validator here guarantees

- **Plain data in, refusal out.** Each validator reads only the payload and the step's witness, in
  the ledger's plain form. It refuses any shape it does not fully understand, with a fixed reason
  string, and does not throw ("refuses %s").
- **No chain reads.** A validator reads no chain state and makes no network call. Everything it
  checks against comes from the witness the bot read and the kernel recorded with the step (review).
- **Pinned readings.** A change to what a validator claims or allows changes a recorded case and
  fails its test until the validator's `version` is bumped ("reads as recorded under").

## 2. Midnight redemption

`midnightOffersValidator`, id `midnight-offers`, version 6, is specified in
[kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), except for this rule, which version 3
added, and the options in §3, which version 5 added. Version 6 only adds a refusal of a buy capped
in assets at the cancellation sentinel (kernel SPEC §9.2; "refuses %s": a buy capped in assets at
the cancellation sentinel), and reads every case recorded under versions 2 to 5 the same way, so
it accepts ledgers recorded under any of them ("accepts ledgers recorded under versions 2 to 5").
Without options, its readings are checked against the version 6 recording, which holds every one of those cases ("reads as recorded under"). Assumes
Midnight `withdraw(Market market, uint256 units, address onBehalf, address receiver)`
as encoded by `@repo/contracts` and `@morpho-org/midnight-sdk`. It takes `units` from the
position's `credit` and from the market's `withdrawable` and `totalUnits`, and transfers `units` of
the loan token to `receiver` (review). It is the quoter's only call that moves principal. The signer
is a Midnight delegate of the maker, so it may already withdraw for the maker onchain and name any
receiver: this rule and the signer policy are all that stop it.

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a
zero-value transaction to this chain's Midnight whose calldata is exactly one `withdraw`, re-encoding
byte for byte, with no witness, where:

- `onBehalf` is the configured maker, and `receiver` is the maker, or the signing account while
  inflows go to it (§3), so the credit is paid only to its owner, or to the signer that supplies it
  to the owner's callback ("refuses %s": a withdrawal on behalf of another maker, to another
  receiver; "reads a redemption paid to the signer as committing nothing, and confirms it");
- the market is on this chain and this Midnight, names its collaterals in strictly ascending token
  order as Midnight requires, and its id is allowlisted. The SDK sorts collaterals before hashing, so
  without the order check a reordered market would hash to an allowlisted id that is not its own
  ("refuses %s": a market on another chain, on another Midnight, not allowlisted; "refuses a
  redemption naming its collaterals out of order");
- `units` is positive ("refuses %s": a withdrawal of zero units).

`units` has no upper bound here: Midnight reverts any amount above the maker's credit or the market's
`withdrawable`, and the kernel's simulation stops it before signing (review). `confirm` accepts any
successful receipt, since the redemption creates no commitment ("reads a redemption of the maker's
credit to the maker as creating no commitment, and confirms it").

**Refuses** a `withdraw` inside a `multicall`, with value, with trailing calldata, with a witness, or
to any target but this chain's Midnight ("refuses %s"). The quoter's signer policy pins the
`withdraw` selector on Midnight with its own constant gas ceiling, `MAX_REDEMPTION_GAS` in
`bots/quoter/src/kernel.ts`, about twice the most a `withdraw` was measured to cost on a Base fork
(review).

## 3. Midnight offers: Blue callback and inflows to the signer

Since version 5, `midnightOffersValidator` takes two options, each optional and independent of the
other ("binds each option on its own"). Without either, it reads every case as §2 describes. With
them, its replay takes the version 5 recording as its reference, since version 6 reads every
recorded callback-funded case the same way ("reads as recorded under"). The sentinel refusal of §2
binds a callback-funded buy too. Assumes Midnight's `take` and `BlueBuyCallback.onBuy`
as summarized in
[kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), and Blue's `MarketParams` tuple as
`marketParamsAbi` in `@morpho-org/morpho-ts` 4.7.0 encodes it (review).

**`callback: { address, market }`** names the maker's `BlueBuyCallback` and the Blue Market it funds
buys from, as `InputMarketParams` from `@morpho-org/blue-sdk`. Only `undefined` leaves it off. The
validator refuses to be built when the option is not an object, when the address is zero or not an
address with a valid checksum, or when the market is missing or its params do not encode: an address
field that is not an address, or an `lltv` that is not a `uint256` bigint ("refuses to be built with
%s"). With it set:

- every buy offer names exactly `address`, and no offer names another callback or carries
  callback data without one ("refuses %s": a buy offer that names no callback, that names another
  callback, callback data with no callback);
- a buy offer's `callbackData` is byte for byte the market's ABI-encoded params: the 160 bytes
  `onBuy` decodes with `abi.decode(data, (MarketParams))`, which Blue hashes into the market's id.
  Data naming another market, and data with bytes after the params that `abi.decode` would ignore,
  are refused ("takes as callback data only the Blue Market params onBuy decodes, which hash to the
  id Blue gave the market"). `blueBuyCallbackData(market)` is that encoding, exported so a bot
  builds its offers' data with the bytes this rule checks (review);
- the Blue Market lends the offer's loan token, since `onBuy` reverts otherwise ("refuses %s": a
  buy offer in a market that lends another token than the Blue Market);
- no sell offer names a callback, reduce-only or borrowing ("refuses %s": a reduce-only sell that
  names the callback, a borrowing sell that names the callback);
- a group is uniform, because every buy in it carries the same callback and data ("refuses %s": a
  buy group that mixes a funded offer with an unfunded one).

These rules hold on every path that creates or carries a tree: an Ecrecover signature, a Setter
ratification, and a publication of either, to the mempool or as a release to `midnight-api` ("reads
as recorded under"). A callback-funded buy group
reserves `loan:<token>` at its cap like any other buy group ("reads a callback-funded buy group as
reserving its loan token at the cap, and a reduce-only sell paying the signer as reserving
nothing").

**`inflowsToSigner`** makes reduce-only sells and redemptions pay the signing account instead of
the maker, while the signer supplies those inflows to the callback. The payee is the `account` the
kernel passes with each read, not an address in the configuration, so no configuration can name a
payee the signer does not hold ("pays only the account that signs, so inflows to another signer are
refused"). The validator refuses to be built when the option is set to anything but a boolean
("refuses to be built with %s"). With it on:

- every reduce-only sell names the signing account as `receiverIfMakerIsSeller` ("refuses %s": a
  reduce-only sell paying the maker, paying someone else);
- every borrowing sell still pays the maker, because the bot never repays that debt itself ("lets a
  borrowing sell pay only the maker, since the bot never repays that debt itself");
- every redemption pays the signing account ("refuses %s": a redemption paid to the maker, paid to
  someone else; "reads a redemption paid to the signer as committing nothing, and confirms it").

When the maker signs, as a local signer does, inflows pay the maker as before ("pays the maker as
before when the maker signs, as a local signer does").

**A changeover strands nothing.** Changing either option, or the callback's market, is a restart,
and the rules bind only what the new run signs or ratifies. Each path on which a kernel reads back
a payload or witness recorded under the earlier configuration reads it as follows, in both
directions for callbacks and inflows, and from one market to another. This guarantee covers what the
validator reads, and the quoter's startup waits for the kernel's own adoption withdrawal to settle
before it publishes (review):

- Adoption at start re-reads each entry's origin under the current configuration. An origin signed
  under another callback, market or payee is refused, so the kernel marks the entry for withdrawal
  by its neutralizer ([kernel SPEC](../kernel/SPEC.md#10-recovery-controller-and-lifecycle) §10,
  "Adoption at start") ("refuses an origin signed before changing the Blue Market and payee, and
  still retires and confirms every earlier entry"). The other changes meet the rules that refuse a
  new signature: a callback turned on or off, and inflows moved to or from the signer
  ("refuses %s": a buy offer that names no callback, a reduce-only sell paying the maker; "binds
  each option on its own").
- The startup check and every neutralizer re-read the stored `setConsumed`. The startup withdrawal
  reads only group ids and the maker, with or without cancel-only groups. None of them reads an
  offer, so each still retires exactly its entries ("refuses an origin signed before changing the
  Blue Market and payee, and still retires and confirms every earlier entry").
- `confirm` checks a cancellation's `SetConsumed` logs, and accepts any successful receipt of a
  redemption whatever it paid, so an earlier run's receipt raises no alarm ("refuses an origin
  signed before changing the Blue Market and payee, and still retires and confirms every earlier
  entry").
- A release stores only its conflict writes, never its payload
  ([kernel SPEC §11.1](../kernel/SPEC.md#111-format)). An earlier run's nonce candidates, a fill or
  neutralizer among them, may be re-sent after a restart, but only as the raw bytes already signed,
  which the kernel broadcasts without reading them again (`resend` in `kernel.ts`). Signing a step
  anew needs its plan, and no plan survives a restart. So none of them is read against the new rules
  (review).

`test/readings/midnight-offers-callback-top-up.json` pins, with both options on, the reading of a
callback-funded ladder on each of those paths and of a release whose buy offers name no callback
("reads as recorded under"). Every other refusal, and the redemption paid to the signer, has its own
named case above.

## 4. Blue funding

`blueFundingValidator(config)`, id `blue-funding`, version 1. `config` is `{ chainId, signer }` and
either `{ mode: 'supply', callback, market }` or `{ mode: 'return', maker, loanToken }`. Assumes
Blue's `supply(MarketParams marketParams, uint256 assets, uint256 shares, address onBehalf, bytes
data)` as encoded by `blueAbi` in `@morpho-org/blue-sdk-viem` 7.8.0, Blue's address and Market id
as `@morpho-org/morpho-ts` 4.7.0 and `@morpho-org/blue-sdk` 8.6.0 give them, and ERC-20
`approve` and `transfer` as encoded by viem's `erc20Abi` (review). It takes no witness. It is how
a bot's signer parks its own loan token, such as the inflows §3 pays it, in a Blue Market for a
lend callback, or, in return mode, hands it back to the maker.

**Refuses to be built** with an unknown mode, a chain ID that is not a positive integer, no Market,
an address that is malformed or carries a wrong checksum, a zero signer, callback, maker or loan
token, or a Market lltv that is not a uint256 ("refuses to be built with %s"). An idle Market's zero
collateral, oracle and IRM are valid. In supply mode it fails with the registry's own error on a
chain the address registry does not know ("refuses to be built for supply on a chain the address
registry does not know"), and refuses one the registry gives no Blue address (review). It keeps the
values its configuration held when built ("reads with the configuration it was built with, whatever
the caller changes later").

**Claims** every transaction to the loan token and, in supply mode, to this chain's Blue, in any
address case, and nothing else ("claims only transactions to Blue and the loan token outside return
mode, in any address case", "claims only transactions to the loan token in return mode").

**Allows**, reading it as creating, exposing, carrying, retiring and consuming nothing, a zero-value
transaction with no witness, read for the configured signer on the configured chain, whose calldata
re-encodes byte for byte, in either hex case, and is ("reads as recorded under"):

- in supply mode, the Market's loan token `approve(Blue, type(uint256).max)` ("reads as recorded
  under");
- in supply mode, Blue's `supply` to the configured Market, by a positive amount of assets and no
  shares, on behalf of the callback, with empty data ("reads as recorded under");
- in return mode, the loan token's `transfer(maker, amount)` of a positive amount ("reads as
  recorded under").

**Refuses** everything else ("reads as recorded under", "refuses %s"): every other Blue function,
so nothing withdraws, borrows or changes an authorization; a supply by shares, of nothing, to
another Market, on behalf of anyone but the callback, or with data; an approval of another spender
or for less than the maximum; a transfer outside return mode, to anyone but the maker, or of
nothing; an approval or a supply in return mode; value; a witness; another sender or chain; any
other target, whatever it carries; a `multicall`; typed data and releases; and calldata that is
cut short or carries trailing bytes, or, through the same decoder, is not hex (review).

**Nothing is committed or consumed.** Each allowed call moves only the signer's own loan token: Blue's
`supply` pulls from its caller, and `transfer` spends its sender's balance (review). A bot must
register supply mode only while every buy offer it quotes names the callback, so that no commitment
it holds draws on that balance and there is nothing to reserve. In return mode the transfer only
adds to the maker's wallet (review). With a local signer the signer's balance is the maker's wallet,
so a wallet-funded buy group left from before the changeover can still fill until its cancellation
is final. A supply that empties the wallet first makes that fill revert, which costs the maker
nothing but breaks the quote; the bot decides whether to wait for those cancellations (review).
Reading the call as consuming would not protect that group either: the quoter caps `loan:<token>`
at its lend exposure and observes no balance, so a consuming call would only shrink lend offers
until it resolved, and a supply larger than the free cap would never be admitted (review). A supply
or transfer planned twice reverts unless the balance covers both, and then only moves more of the
signer's own tokens to the same place; a repeated approval spends nothing. The kernel's fee reserve
covers the gas (review). `confirm` accepts any successful receipt ("treats every receipt as
confirming, since funding promises no commitment"). That holds only for a loan token that reverts
when `approve` or `transfer` fails, as USDC does: one that returns `false` instead leaves a
successful receipt that moved nothing. A bot that registers this validator with another token must
check that first (review).

The amount has no upper bound here: Blue and the token revert above the signer's balance, and the
kernel's simulation stops the call before signing. Whether a supply mints a share and loses under a
basis point to rounding is the bot's decision from its own read, since a validator reads no chain
state (review). A bot that registers this validator must also list Blue and the loan token in its
kernel's policy targets and pin the `approve`, `supply` and `transfer` selectors in its signer
policy (review).

## What is deliberately left out

- **Economic judgement.** Whether an offer or a transfer is worth making is the bot's strategy. A validator bounds what the call may do, not whether it should be sent.
- **Midnight offers.** `midnightOffersValidator` is specified in
  [kernel SPEC §9.2](../kernel/SPEC.md#92-midnight-offers), not here, except for its redemption rule
  (§2) and its options (§3). Since `midnight-offers@4`, a buy group may span allowlisted markets, so
  one lend budget can be quoted in several markets.
- **The callback's backing.** The validator pins the callback by address and market. Whether that
  address is a registered `BlueBuyCallback` the maker owns, and whether its position or the
  market's liquidity covers a group's cap, are chain state it does not read (§1): a take past the
  backing reverts, and a bot that sets `callback` must verify it at startup before naming it in an
  offer, as the quoter does (review).
