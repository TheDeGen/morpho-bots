import { contract } from '@morpho-org/viem-dlc/solidity';

const FIXTURES = './fixtures/RollerLensFixtures.sol';

export const MidnightFixture = contract(FIXTURES, 'MidnightFixture');
export const BlueFixture = contract(FIXTURES, 'BlueFixture');
export const RollingFixture = contract(FIXTURES, 'RollingFixture');
