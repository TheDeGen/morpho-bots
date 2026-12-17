import { contract } from '@morpho-org/viem-dlc/solidity';

// Keep this lens independent: it calls real `Morpho.accrueInterest`, not the vendored math, so it
// is nonpayable and runs through a plain deployless `eth_call`, never viem-dlc's STATICCALL envelope.
export const VaultV2AccrualReferenceLens = contract('./fixtures/VaultV2AccrualReferenceLens.sol');
