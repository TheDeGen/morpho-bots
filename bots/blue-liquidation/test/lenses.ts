import { contract } from '@morpho-org/viem-dlc/solidity';

export const MorphoFixture = contract('./fixtures/BlueLiquidationFixtures.sol', 'MorphoFixture');
export const DependencyFixture = contract(
  './fixtures/BlueLiquidationFixtures.sol',
  'DependencyFixture',
);
