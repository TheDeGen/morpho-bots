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

## Trading faster

Two things changed in the simulator first, and every figure in this section and the next includes them
unless it says otherwise. They make it act as the live bot does:

- **All lending offers share one size**, that of the Market with the least room, unless that Market is
  nearly full. The tables above sized each Market by itself, which lent more than the bot can.
- **It looks at the market every 5 minutes, not every 15.** Together they took 10,000 USDC under
  `measured` rivals from 43% a year to 36%.

Starting a period a few hours later moves its result by a few points, so these are averages over three
start times.

Refilling republishes an offer once under a quarter of it is left, instead of leaving it nearly empty
for up to four hours. It keeps the standing price until new ones are due.

| Rivals     | Without, middle | average | With, middle | average |
| ---------- | --------------- | ------- | ------------ | ------- |
| `measured` | 40.3%           | 41.3%   | 44.0%        | 54.5%   |
| `active`   | 34.8%           | 36.2%   | 36.1%        | 42.9%   |
| `cautious` | 10.4%           | 11.1%   | 10.4%        | 11.2%   |

It is **kept**. It helps small sums most: over the whole of August to December it took 1,000 USDC from
65% to 119% under `measured` rivals, but 10,000 USDC only from 33% to 36%. In the `cautious` case it
changes nothing. It takes 7 to 10 publications a day, not 6.

Three more ideas were tried on top of it. These runs came before the two changes above, and
their refills also took new prices, so compare them only with each other. The last columns are one run from 1 August to 22 December, above Blue.

| Setting                                    | `measured` middle | average | whole run | `cautious` middle | average | whole run |
| ------------------------------------------ | ----------------- | ------- | --------- | ----------------- | ------- | --------- |
| Refilling alone                            | 45.4%             | 55.2%   | 38.6%     | 11.3%             | 11.0%   | 9.0%      |
| Answering a rival within minutes           | 45.2%             | 55.6%   | 37.6%     | 10.9%             | 11.2%   | 9.4%      |
| Lending more cheaply where borrowers repay | 46.3%             | 52.3%   | 35.1%     | 11.4%             | 12.2%   | 9.4%      |

- **Answering rivals: dropped.** It lowered the middle in both cases.
- **Preferring Markets where borrowers repay early (`repaidPull` 0.25): dropped, against the rule
  above.** It passed on the middle period by about a point, but lost 3 points on the average and on
  the whole run under `measured` rivals, and a milder setting of 0.1 lowered the middle. That looks
  like luck. It did help in the `cautious` and `active` cases, so it is worth another look on new data.
- **Keeping a fifth to a half of the money back for repaid cash: dropped.** It lowered the middle in
  every case, from a single start time.
- **Racing for repaid cash: not built.** Borrowers repaid 10.3 million USDC early after 31 August. Only
  8% of it was withdrawn within 15 minutes, and a third within six hours, so checking every few minutes
  is enough. What limits the desk is money: in September and October it had almost none left to lend
  for about half the time that such cash was waiting.

One continuous run from 1 August to 22 December, a year, with refilling:

| Capital | `measured` | `cautious` | Blue |
| ------- | ---------- | ---------- | ---- |
| 1,000   | 119.3%     | 30.0%      | 4.6% |
| 10,000  | 35.7%      | 14.1%      | 4.6% |
| 25,000  | 24.7%      | 10.5%      | 4.6% |
| 50,000  | 16.1%      | 8.1%       | 4.6% |

Small sums earn high rates because little money is enough to catch the best trades. Those trades don't
grow with it.

## Trying to break it

One run from 1 August to 22 December, a year, with one thing changed at a time.

| What changes                                    | 1,000: `measured` | `cautious` | 10,000: `measured` | `cautious` |
| ----------------------------------------------- | ----------------- | ---------- | ------------------ | ---------- |
| Nothing                                         | 119.3%            | 30.0%      | 35.7%              | 14.1%      |
| Only the six busiest Markets, as the pilot does | 116.7%            | 28.4%      | 33.1%              | 13.7%      |
| Its five largest counterparties never came      | 97.2%             | 27.8%      | 27.6%              | 13.8%      |
| Half the trades                                 | 70.1%             | 23.2%      | 29.1%              | 11.2%      |
| Half the early repayments                       | 36.8%             | 12.1%      | 19.5%              | 9.5%       |
| No early repayments                             | 26.6%             | 6.0%       | 16.5%              | 6.3%       |
| Offers live after 15 minutes, not one           | 110.5%            | 28.7%      | 40.6%              | 14.1%      |
| Down for a day every week                       | 91.1%             | 25.6%      | 31.3%              | 12.8%      |
| Gas at 0.20 USDC a publication                  | 14.5%             | -28.9%     | 26.6%              | 8.9%       |

- **Early repayments matter most.** They are more than half of the profit in every case. "Half" leaves every other
  lender's withdrawals as they were, so it is harsher than it sounds.
- **Profit comes in bursts.** Ten days made about 60% of it at both sizes under `measured` rivals.
- **By chance alone, a year at 10,000 USDC** would land between 17% and 59% under `measured` rivals and
  10% and 18% in the `cautious` case, nine times in ten. That resamples these months by the week, so it
  can't show a different kind of market.
- **No setting is on a knife's edge.** Changing any of ten by half, up or down, left at least 34.9% and
  9.5% at 10,000 USDC. At 1,000 the worst were 85.1% and 23.0%.
- **BTC and ETH collateral alone loses nothing.** A Market backed by savUSD was among the busiest
  in the two months to 22 December, but the desk made almost nothing in it. The pilot now leaves such Markets out.

**Gas** was assumed to be 0.02 USDC. Three publications by others on 25 December cost 0.001 to 0.002, and
the desk's also cancel what they replace. Base's fee had stayed near its floor since March. Reaching 0.20 would take a fee last seen in early 2024.

## Other chains

Every take on all six chains, through 25 December, in the last 30 days:

| Where           | Volume      | Takes | Takers |
| --------------- | ----------- | ----- | ------ |
| Ethereum, USDC  | 26,475,000  | 84    | 29     |
| Base, USDC      | 4,075,000   | 9,739 | 1,562  |
| Ethereum, USDT  | 101,000     | 1     | 1      |
| Everything else | under 1,000 | 6     | -      |

**Ethereum: no.** A few large parties trade with each other there. Replayed from October, before the
simulator changes above, the desk made
2 to 13 fills and 2.4% to 4.4% a year with gas at 0.10 USDC, against 4.3% in Blue. At 1 USDC a
publication, 10,000 USDC lost 16% to 18%.

## How far to trust this

These eight periods were used to choose among roughly 180 settings, so expect less than they show. The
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

## Hedged and directional books

Studied on 24 December with hourly Hyperliquid funding from May 2023, and Binance prices and funding
from 2020. These were one-off studies outside `tools/desk`: nothing here is built, and no command
reproduces it. "Hedged" means long BTC and short the same amount of BTC perpetuals, which earns the
funding that longs pay.

The lending desk earns less the more money it has, as [the table above](#trading-faster) shows, so these
were tested as uses for the rest.

**Earning funding, hedged: yes, for money the desk can't use.** Return a year, always invested:

| Book                                                      | 2024  | 2025  | 2026 to June | 2026 from July |
| --------------------------------------------------------- | ----- | ----- | ------------ | -------------- |
| BTC, 30% margin, no loan                                  | 20.5% | 8.2%  | 2.2%         | 6.0%           |
| BTC, borrowing half its value on Midnight at a fixed rate | 30.2% | 9.5%  | -0.3%        | 6.9%           |
| BTC, Hyperliquid portfolio margin                         | 33.7% | 11.6% | 3.0%         | 9.1%           |
| HYPE, Hyperliquid portfolio margin                        | none  | 24.0% | 8.2%         | 10.9%          |

- Before July 2026 the Midnight row assumes 6%, and the portfolio margin rows assume today's 5% loan
  rate. Neither product existed for most of that time.
- Funding was below Blue's rate from February to May 2026. Entering only when it had been high for a
  week cost more in fees than it saved from July on.
- Hyperliquid lends USDC against BTC at 5%, under the 6.1% that borrowers pay on Midnight. So Midnight
  isn't the cheapest place to finance this. Its advantage is that the rate is fixed.
- The hedge removes price risk, not the risk of the exchange, the bridge or the wrapped token.
- ZEC and PUMP pay more, but their price jumps would have liquidated the short.

**Selling loans before owning them, against hedged BTC: no.** It would make the desk two-sided even
with no inventory. At 10,000 USDC it cut the middle period from 42.5% to about 33%, because the hedge
ties up money that lending uses better. At 50,000 and 100,000 it added nothing either.

**Betting on interest rates: no.** Borrowing at Midnight's fixed rate to sit in Blue made 0.6 points a
year in August and lost 0.2 to 1.3 points from October on. Buying loans on sale with money borrowed in
Blue lost in every month. Changes in funding barely predict changes in Blue's rate.

**Following the trend in BTC and ETH: a small sleeve, for a real risk.** The average of six standard
look-backs, from 20 to 180 days, long or short, sized to 25% volatility. None was picked for its result.

- From 2024 it made 10.8% a year with Hyperliquid's funding, and at worst fell 21%.
- Sized to 10% volatility, a year should bring about 5%, between -7% and 18% nine times in ten. About
  one year in four loses money.
- It doesn't move with the desk's profits (correlation -0.02).
- August to December was much better than that, so a combined backtest over those months flatters it.
