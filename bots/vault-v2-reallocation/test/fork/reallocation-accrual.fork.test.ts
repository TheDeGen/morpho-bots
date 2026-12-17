import type { Address, Hex, StateOverride } from 'viem';

import { getChainAddresses } from '@morpho-org/blue-sdk';
import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { DETERMINISTIC_DEPLOYMENT_PROXY, withLenses } from '@morpho-org/viem-dlc/solidity';
import { base, createDeploylessClient, rpcEndpoints } from '@repo/kit';
import { advanceRateAtTarget } from '@repo/utils';
import {
  concat,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  keccak256,
  parseUnits,
  toHex,
  zeroHash,
} from 'viem';
import { call, getStorageAt } from 'viem/actions';
import { describe, expect, it } from 'vitest';

import { lenses } from '../../generated/lenses.js';
import { readVaultV2Snapshots } from '../../src/vault-data';
import { VaultV2AccrualReferenceLens } from '../generated/index.js';

// Compare the projection to real `Morpho.accrueInterest` at one block, without shared math.
// The pinned Base Gauntlet USDC Prime fixture uses the supported single-adapter shape.
// CI needs only its existing `RPC_URL_8453`.

const VAULT = getAddress('0x050cE30b927Da55177A4914EC73480238BAD56f0');
const FORK_BLOCK = 51_600_000n;

const RPC_URL = process.env.RPC_URL_8453?.trim();
const EOA = getAddress(`0x${'11'.repeat(20)}`);

// Morpho's `mapping(Id => Market) public market` is storage slot 3; the struct packs `lastUpdate`
// (low 128) and `fee` (high 128) into its third word.
const MORPHO_MARKET_SLOT = 3n;
const FORCED_FEE = parseUnits('0.25', 18);

const describeFork = RPC_URL ? describe : describe.skip;

const {
  blue: morpho,
  adaptiveCurveIrm,
  vaultV2Factory,
  morphoMarketV1AdapterFactory,
  morphoMarketV1AdapterV2Factory,
} = getChainAddresses(base.id);
if (!vaultV2Factory || !morphoMarketV1AdapterFactory || !morphoMarketV1AdapterV2Factory) {
  throw new Error('Base is missing a VaultV2 factory address');
}
const contracts = {
  morpho,
  adaptiveCurveIrm,
  vaultV2Factory,
  marketV1AdapterFactory: morphoMarketV1AdapterFactory,
  marketV1AdapterV2Factory: morphoMarketV1AdapterV2Factory,
};

const makeClient = () =>
  createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, RPC_URL) }).extend(
    withLenses(lenses),
  );

function marketFeeSlot(id: Hex): Hex {
  const slot = BigInt(
    keccak256(
      encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, MORPHO_MARKET_SLOT]),
    ),
  );
  return toHex(slot + 2n, { size: 32 });
}

/** Reads the reference lens through a plain deployless `call`, so its own accrual runs. */
async function readReferenceLens(
  client: Parameters<typeof call>[0],
  { vault, stateOverride }: { vault: Address; stateOverride?: StateOverride },
) {
  const { abi, bytecode } = VaultV2AccrualReferenceLens;
  const initcode = encodeDeployData({
    abi,
    bytecode,
    args: [
      morpho,
      adaptiveCurveIrm,
      contracts.vaultV2Factory,
      contracts.marketV1AdapterFactory,
      contracts.marketV1AdapterV2Factory,
    ],
  });
  const { data } = await call(client, {
    to: getContractAddress({
      opcode: 'CREATE2',
      from: DETERMINISTIC_DEPLOYMENT_PROXY,
      salt: zeroHash,
      bytecode: initcode,
    }),
    factory: DETERMINISTIC_DEPLOYMENT_PROXY,
    factoryData: concat([zeroHash, initcode]),
    blockNumber: FORK_BLOCK,
    stateOverride,
    data: encodeFunctionData({ abi, functionName: 'lens', args: [[{ vault, eoa: EOA }]] }),
  });
  if (!data) throw new Error('reference lens returned no data');
  const [row] = decodeFunctionResult({ abi, functionName: 'lens', data });
  if (!row) throw new Error('reference lens returned no row');
  return row;
}

/** Reads the production lens for {@link VAULT} at the fork block, as the bot would. */
async function readProjected(stateOverride?: StateOverride) {
  const inputs = [{ vault: VAULT, eoa: EOA }];
  const page = await readVaultV2Snapshots(makeClient(), {
    args: inputs,
    contracts,
    blockNumber: FORK_BLOCK,
    stateOverride,
  });
  const projected = mapLensResults(inputs, page, { key: ({ vault }) => vault }).get(VAULT);
  if (!projected) throw new Error('lens returned no row');
  return projected;
}

describeFork('vault-v2 read-only accrual equals onchain accrual', () => {
  it('matches the reference lens on every sizing field', async () => {
    const [projected, reference] = await Promise.all([
      readProjected(),
      readReferenceLens(makeClient(), { vault: VAULT }),
    ]);

    expect(reference.markets.length).toBeGreaterThan(0);
    expect(projected.markets).toHaveLength(reference.markets.length);
    expect(projected.isVaultV2).toBe(reference.isVaultV2);
    expect(projected.isAllocator).toBe(reference.isAllocator);
    expect(projected.totalAssets).toBe(reference.totalAssets);
    expect(projected.idleAssets).toBe(reference.idleAssets);
    expect(projected.adapters).toEqual(reference.adapters);
    expect(projected.adapterCap).toEqual(reference.adapterCap);

    let accrued = 0;
    reference.markets.forEach((want, i) => {
      const got = projected.markets[i];
      const label = `market ${i}`;
      expect(got?.id, label).toBe(want.id);
      expect(got?.capId, label).toBe(want.capId);
      expect(got?.params, label).toEqual(want.params);
      expect(got?.cap, label).toEqual(want.cap);
      expect(got?.collateralCap, label).toEqual(want.collateralCap);
      expect(got?.totalSupplyAssets, label).toBe(want.totalSupplyAssets);
      expect(got?.totalSupplyShares, label).toBe(want.totalSupplyShares);
      expect(got?.totalBorrowAssets, label).toBe(want.totalBorrowAssets);
      expect(got?.vaultAssets, label).toBe(want.vaultAssets);
      expect(got?.elapsed, label).toBe(want.elapsed);
      // The one value that moved offchain. The reference's `rateAtTarget` is what Blue's own
      // `borrowRate` advanced it to, so this checks `advanceRateAtTarget` against the chain rather
      // than against itself — without it the client-side advance is the only unverified step left.
      expect(got ? advanceRateAtTarget(got) : undefined, label).toBe(want.rateAtTarget);
      if (want.elapsed > 0n && want.totalBorrowAssets > 0n) accrued += 1;
    });
    // Guards the guard: with nothing accruing, every field matches trivially and this proves nothing.
    expect(accrued, 'fixture must include an accruing market').toBeGreaterThan(0);
  });

  it('dilutes totalSupplyShares exactly as Blue does, under a forced market fee', async () => {
    // Blue's per-market `fee` is 0 on every live Base market, so the diff above never reaches the
    // fee-share branch — the arithmetic with no other implementation in this repo. Forcing a fee by
    // state override closes that; the reference still has Blue itself mint the shares.
    const client = makeClient();
    const plain = await readReferenceLens(client, { vault: VAULT });
    const ids = plain.markets.map((m) => m.id);
    expect(ids.length).toBeGreaterThan(0);

    const stateDiff = await Promise.all(
      ids.map(async (id) => {
        const slot = marketFeeSlot(id);
        const current = await getStorageAt(client, {
          address: morpho,
          slot,
          blockNumber: FORK_BLOCK,
        });
        const lastUpdate = BigInt(current ?? '0x0') & ((1n << 128n) - 1n);
        return { slot, value: toHex((FORCED_FEE << 128n) | lastUpdate, { size: 32 }) };
      }),
    );
    const stateOverride = [{ address: morpho, stateDiff }];

    const [projected, reference] = await Promise.all([
      readProjected(stateOverride),
      readReferenceLens(client, { vault: VAULT, stateOverride }),
    ]);

    let diluted = 0;
    reference.markets.forEach((want, i) => {
      const got = projected.markets[i];
      expect(got?.totalSupplyShares, `market ${i} totalSupplyShares`).toBe(want.totalSupplyShares);
      expect(got?.totalSupplyAssets, `market ${i} totalSupplyAssets`).toBe(want.totalSupplyAssets);
      expect(got?.vaultAssets, `market ${i} vaultAssets`).toBe(want.vaultAssets);
      // Shares actually higher than the unmodified read is the only proof the override landed. An
      // endpoint that silently ignored it would take the fee == 0 path in BOTH lenses and match
      // trivially, leaving the branch this whole case exists for unexecuted.
      const before = plain.markets[i];
      if (before && want.totalSupplyShares > before.totalSupplyShares) diluted += 1;
    });
    expect(diluted, 'fee override must actually mint fee shares').toBeGreaterThan(0);
  });
});
