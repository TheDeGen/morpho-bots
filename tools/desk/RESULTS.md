# Results

What each change to the desk was worth, on Base USDC data recorded from July to 22 December 2026. Data
from 22 December on is held back for one final test.

Every figure is a yearly return above what Blue paid, in two-week periods that follow six weeks of
training: the middle period, then the worst. `desk evaluate` and `desk calibrate` reproduce them.

## Is the simulator right?

**The best live price wins.** Among makers that filled just before and after, 95% of lending dollars
and 99% of resale dollars went to the best offer. Applying that rule to their recorded offers gives
the two largest makers' fills to within 4%.

**Undercutters looked weak because their offers were small or unfunded.** One quoted about 18 USDC at
a time. Others had run out of loans to sell.

**Large makers rarely answer.** After an undercut of 500 USDC or more, these are the shares that
matched it within four hours, and that moved as far in the four hours before:

| Side    | Maker    | Undercuts | Answered | Moved anyway |
| ------- | -------- | --------- | -------- | ------------ |
| Resale  | `0x7196` | 77        | 16%      | 3%           |
| Lending | `0x2Bf5` | 135       | 4%       | 0%           |
| Lending | `0x2ab0` | 206       | 3%       | 0%           |
| Lending | `0xB4fb` | 38        | 37%      | 0%           |

The samples are small, and nobody here undercut a large maker for weeks on end. A desk that does may
provoke more, so a change must also hold up in the `cautious` case.

## The `demand` strategy

A change stays only if it raises the middle period under `measured` rivals and doesn't hurt the
`cautious` case.

| Rivals     | `baseline` middle | worst | `demand` middle | worst |
| ---------- | ----------------- | ----- | --------------- | ----- |
| `passive`  | 4.6%              | -0.2% | 5.7%            | 1.0%  |
| `measured` | 4.3%              | -0.2% | 5.4%            | 1.0%  |
| `active`   | 3.2%              | -0.3% | 4.3%            | 0.8%  |
| `cautious` | 0.6%              | -0.4% | 1.2%            | -0.2% |

The periods are far from even: under `measured` rivals they run 1.0, 1.7, 3.7, 1.2, 7.2, 17.7, 56.6
and 25.3%. The large ones, from late October on, are when lenders began to buy loans in size.

**Kept**

- **Lending more cheaply where loans resell** (`resalePull`). This is most of the gain. It raised the
  average period by 3 points and lifted the worst above zero.
- **Holding out for part of what lenders lately accepted** (`resalePatience`). A small gain.
- **Beating rivals by two ticks instead of three.** They rarely answer, so the third was a gift.
- **Following Blue's trend** (`trendFollowing`). It raised the middle by about a point, but the data
  holds one rise and one fall, so this is the part most likely to disappoint.

**Dropped**

- **Requoting more often.** At 0.02 USDC a time, every 30 minutes costs more than it wins.
- **Requoting as soon as new loans aren't on offer.** It raised the average but lowered the middle.
- **Asking more when cash runs low.** No effect.
- **Splitting resales over several prices.** The dearer parts sold too slowly.
- **Taking other makers' offers.** The rebuilt books hold apparent bargains, but also books crossed for
  hundreds of hours, which live ones never are. The data can't test this. Live journals can.

## Redeeming early

When borrowers repay before maturity, their cash waits in the Market, and any lender there can redeem
a loan at par for it. On 22 December the busiest Market held 162,000 USDC this way. The desk now
redeems whatever it can. Where a whole offer is covered, it also gives up its `lendingEdge` to win more
loans.

| Rivals     | Without, middle | worst | With, middle | worst |
| ---------- | --------------- | ----- | ------------ | ----- |
| `passive`  | 5.7%            | 1.0%  | 43.2%        | 1.0%  |
| `measured` | 5.4%            | 1.0%  | 42.5%        | 1.0%  |
| `active`   | 4.3%            | 0.8%  | 37.1%        | 1.0%  |
| `cautious` | 1.2%            | -0.2% | 11.1%        | 0.1%  |

- **The cash is really there.** Repayments less withdrawals on record match the contract's own balance
  in all 1,335 Markets.
- **It is a small part of a small prize.** Redeeming made the desk about 930 USDC over the eight
  periods. Real accounts made about 24,000 the same way, half of it one large lender's. It won't grow
  with more capital.
- **It holds up if others are quicker.** With repaid cash reaching the desk an hour late the middle is
  39.1%, six hours late 31.9%, and with a tenth of it never reachable 33.0%. In the `cautious` case
  these are 6.4, 5.7 and 7.5%.
- **It never lends below the fair rate for it.** Somebody else can take the cash first, even in the
  transaction that borrows from the desk. Lending more cheaply won nothing extra, so the desk is only
  ever left with a fairly priced loan.
- **It depends on borrowers repaying early and lenders leaving the cash there.** At least seven
  accounts already redeem within the hour, and more will. Expect this gain to shrink.

The tables above this section were measured without redemption. `desk evaluate` now redeems for both
strategies, which takes `baseline` to 25.5% under `measured` rivals and 7.5% in the `cautious` case.

Requoting hourly instead of every four hours was tried again on top of this. It hurt the worst period
and the `cautious` case, so it was dropped again.

## How far to trust this

These eight periods were used to choose among roughly 150 settings, so expect less than they show. The
held-back data is the fair test.

## Other opportunities

**Mispriced offers: nothing there now.** On 22 December `desk scan` read 2,724 books on six chains and
found one offer worth taking, for 0.09 USDC. The paper desk scans Base USDC every round, and `status`
shows the best it has seen.

**Liquidations: real, but don't count on them.** All 2,889 price-triggered liquidations of listed Base
USDC loans through 22 December, with each winner's gas from its receipt and the oracle price in its
block:

| Month    | Repaid  | Incentive | Gas   | Left   |
| -------- | ------- | --------- | ----- | ------ |
| November | 377,723 | 16,560    | 6,332 | 10,228 |
| December | 457,428 | 20,069    | 5,373 | 14,696 |

- 95% of it fell on ten days, the last of them 5 December.
- 77 accounts shared it, and the best eight took most. The 30 that joined after 24 November kept a
  median of 26 USDC each, and 166 on average. Swap costs and failed attempts come off that.
- It isn't only a race. In a sample of 360 worth at least 100 USDC, about half were taken in the block
  that made them possible, but a quarter had been open for five minutes or more.

A newcomer should expect about 100 USDC in a month with a few volatile days, and nothing in a calm one.
`bots/midnight-liquidation` needs no capital beyond gas, so it is worth running read-only beside the
desk later. It isn't worth delaying the pilot for.

**Holding BTC or ETH to borrow against: no.** A simulation held 3,000 USDC of cbBTC from August to
22 December and sold loans against it at up to 40% of its value, keeping the proceeds in Blue. That
earned 3 USDC, where Blue alone would have paid 54, and BTC's fall cost 854. With a 50% crash added on
1 December the loan reached 85% of the collateral, one point from liquidation. Nobody bought loans
backed by wstETH at all. The same lenders pay the desk more when it resells loans it holds.
