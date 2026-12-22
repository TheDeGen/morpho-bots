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

These eight periods were used to choose among roughly 150 settings, so expect less than they show. The
held-back data is the fair test.
