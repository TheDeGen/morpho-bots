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

## Baseline

| Rivals     | Middle | Worst |
| ---------- | ------ | ----- |
| `passive`  | 4.6%   | -0.2% |
| `measured` | 4.3%   | -0.2% |
| `active`   | 3.2%   | -0.3% |
| `cautious` | 0.6%   | -0.4% |
