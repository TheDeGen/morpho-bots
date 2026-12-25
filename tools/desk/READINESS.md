# Ready to launch?

What was tested before any money goes in, what to check in launch week, and when to stop. The steps
themselves are in [PILOT.md](./PILOT.md), and the figures behind this in [RESULTS.md](./RESULTS.md).

## Where it stands

| Question                                  | Answer                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Where should it run?                      | USDC on Base. No other chain or token has enough trade                                           |
| Does the live bot quote what was tested?  | Yes. On 25 December all six prices matched the paper desk to the tick. Sizes follow one rule too |
| Is six Markets enough?                    | Yes. It earns nearly what quoting every Market does                                              |
| Can gas eat the profit?                   | Not today. Publishing costs well under the 0.02 USDC that was assumed                            |
| Does it survive a crash or a dead server? | Yes. It resumes, or its offers end by themselves within about six hours                          |
| Does it lean on one customer?             | No. Without its five largest counterparties it keeps most of its return                          |
| What does it lean on?                     | Borrowers repaying early. Without that, `cautious` barely beats Blue                             |
| Is it proven on data it was not tuned on? | **Not yet.** That needs some weeks of data from 22 December on                                   |
| Do rivals react as assumed?               | **Unknown.** Only real offers can tell, which is what the pilot is for                           |

## Launch week

Every line must hold. If one doesn't, wait.

1. **Fresh data still shows a profit.** Collect again, then run the final exam once in each case. It
   must beat Blue in both. Whatever it shows goes into RESULTS.md, and no setting changes because of it.

   ```sh
   bun run desk collect data
   bun run desk backtest data --from 2026-12-22 --to TODAY --capital 1000 --rivals measured
   bun run desk backtest data --from 2026-12-22 --to TODAY --capital 1000 --rivals cautious
   ```

2. **Borrowers still repay early.** In those reports, early redemption must still be a large part of
   the profit. With half the repayments the `cautious` return falls by more than half at 1,000 USDC.
3. **`desk pilot` still writes a configuration**, with at least three Markets in it.
4. **A day of watching is clean**: every setup check passes, no `failed` cycle repeats, and the
   `normal` paper desk beside it quotes the same Markets.
5. **You have rehearsed the way out**: `pilot down`, then `invalidate`, once at the 100 USDC stage
   while nothing is wrong.
6. **The key exists in one place**, the server's `.env.pilot`, in a wallet that holds nothing else.

## What to expect

The pilot's own setup, replayed from 1 August to 22 December: six Markets chosen anew every two weeks,
offers five minutes late, and 0.005 USDC of gas. USDC a week:

| Capital | `measured` | `cautious` | `cautious`, half the trades and repayments | Blue |
| ------- | ---------- | ---------- | ------------------------------------------ | ---- |
| 100     | 5.77       | 1.41       | 0.14                                       | 0.09 |
| 1,000   | 25.63      | 6.36       | 1.80                                       | 0.87 |

- Take about 0.50 a week off each 1,000 USDC figure. The backtest keeps idle cash in Blue, and the
  pilot leaves it in the wallet.
- Three of the ten fortnights earned less than Blue, so one bad fortnight proves nothing.
- The 100 USDC stage tests the machinery. Its profit is too small to judge.

## Stop, and don't restart before looking

- It stopped itself. `equity-below-minimum` means a 5% loss, and `loss-factor-moved` a default.
- After four weeks it is behind the `cautious` paper desk.
- Morpho turns on a fee for lenders. The desk then asks that much more, which nobody has tested.
- A Market it holds loans in drops off Morpho's list, or its collateral loses its price.

## When to add money

Only after four weeks at 1,000 USDC that beat Blue after gas and landed between the two paper desks.
The quoter refuses more than 1,000 USDC on purpose, so going further is a code change and a new review.
Expect less for each dollar added: the backtest makes 14% to 36% a year on 10,000 USDC, and 8% to 16%
on 50,000.

## What no test here covers

- **A default.** Borrowers on Base have cost lenders under a cent so far. The pilot accepts only BTC and ETH
  collateral, but up to half its money can be in one Market, and a default there could take all of that.
- **A bug in Midnight itself**, or USDC losing its peg.
- **Morpho's API lying.** The bot trusts it for rival prices, resales, repayments and Blue's rate, and
  has no second source. False ones could make it lend far too cheaply.
- **The end of a Market.** The one that earned the most matured on 25 December 2026. Earlier ones were
  replaced by the next month's, and the desk moved with them, but nothing guarantees that.
