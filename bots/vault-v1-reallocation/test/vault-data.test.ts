import { describe, expect, it } from 'vitest';

import { VaultV1AccrualReferenceLens } from './generated/index.js';

describe('the accrual reference lens', () => {
  it('stays state-changing, so it stays an independent oracle', () => {
    // The fork equivalence test diffs the projection against this fixture. Its value is that Blue
    // performs the accrual, which requires the state-changing `accrueInterest` — so if someone
    // "fixes" it to view, the gate silently starts comparing the projection against itself.
    const lens = VaultV1AccrualReferenceLens.abi.find(
      (item) => item.type === 'function' && item.name === 'lens',
    );
    expect(lens?.stateMutability).toBe('nonpayable');
  });
});
