import { contract } from '@morpho-org/viem-dlc/solidity';

const FIXTURES = './fixtures/MidnightLensFixtures.sol';

export const MockMidnight = contract(FIXTURES, 'MockMidnight');
export const MockOracle = contract(FIXTURES, 'MockOracle');
export const RevertingGate = contract(FIXTURES, 'RevertingGate');
