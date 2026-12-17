import { buildLenses } from '@morpho-org/viem-dlc/solidity/build';

await buildLenses({ include: ['src'], outDir: 'generated' });
