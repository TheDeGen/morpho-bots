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
import { readVaultV1Snapshots } from '../../src/vault-data';
import { VaultV1AccrualReferenceLens } from '../generated/index.js';

// Compare the projection to real `Morpho.accrueInterest` at one block, without shared math.
// The pinned Base vaults span several IRMs and loan assets, and none is the fee recipient.
// CI needs only its existing `RPC_URL_8453`.

/** Gauntlet USDC Prime: the fixture the fee and fee-recipient cases override. */
const VAULT = getAddress('0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61');
const VAULTS = [
  VAULT,
  getAddress('0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca'), // Moonwell Flagship USDC
  getAddress('0xbeeF010f9cb27031ad51e3333f9aF9C6B1228183'), // Steakhouse USDC
  getAddress('0xa0E430870c4604CcfC7B38Ca7845B1FF653D0ff1'), // Moonwell Flagship ETH
  getAddress('0x6b13c060F13Af1fdB319F52315BbbF3fb1D88844'), // Gauntlet WETH Core
];
const FORK_BLOCK = 51_600_000n;

const RPC_URL = process.env.RPC_URL_8453?.trim();

const EOA = getAddress(`0x${'11'.repeat(20)}`);

const describeFork = RPC_URL ? describe : describe.skip;

const makeV1Client = () =>
  createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, RPC_URL) }).extend(
    withLenses(lenses),
  );

const { blue: morpho, adaptiveCurveIrm } = getChainAddresses(base.id);

describeFork('vault-v1 read-only accrual equals onchain accrual', () => {
  it('matches the reference lens on every sizing field of every vault', async () => {
    const client = makeV1Client();
    const args = VAULTS.map((vault) => ({ vault, eoa: EOA }));

    const page = await readVaultV1Snapshots(client, {
      args,
      contracts: { morpho, adaptiveCurveIrm },
      blockNumber: FORK_BLOCK,
    });
    const projected = mapLensResults(args, page, { key: ({ vault }) => vault });

    let accruedMarkets = 0;
    for (const vault of VAULTS) {
      // The reference is `nonpayable`, so viem's `readContract` rejects it at the type level and the
      // envelope could never carry it. A plain deployless `call` has no `policy` sentinel, so
      // viem-dlc forwards it unchanged and Blue's own accrual runs inside the `eth_call`.
      const reference = await readReferenceLens(client, { vault });
      const got = projected.get(vault);

      expect(reference.markets.length, vault).toBeGreaterThan(0);
      expect(got?.markets, vault).toHaveLength(reference.markets.length);
      expect(got?.owner, vault).toBe(reference.owner);
      expect(got?.curator, vault).toBe(reference.curator);
      expect(got?.isAllocator, vault).toBe(reference.isAllocator);

      reference.markets.forEach((want, i) => {
        const market = got?.markets[i];
        const label = `${vault} market ${i}`;
        expect(market?.id, label).toBe(want.id);
        expect(market?.params, label).toEqual(want.params);
        // Every field reallocation sizing reads. `totalSupplyShares` is what fee dilution moves, and
        // `vaultAssets` is derived from both totals — a wrong fee share shows up here first.
        expect(market?.totalSupplyAssets, label).toBe(want.totalSupplyAssets);
        expect(market?.totalSupplyShares, label).toBe(want.totalSupplyShares);
        expect(market?.totalBorrowAssets, label).toBe(want.totalBorrowAssets);
        expect(market?.vaultAssets, label).toBe(want.vaultAssets);
        expect(market?.cap, label).toBe(want.cap);
        expect(market?.elapsed, label).toBe(want.elapsed);
        // The one value that moved offchain. The reference's `rateAtTarget` is what Blue's own
        // `borrowRate` advanced it to, so this checks `advanceRateAtTarget` against the chain rather
        // than against itself — without it the client-side advance is the only unverified step left.
        expect(market ? advanceRateAtTarget(market) : undefined, label).toBe(want.rateAtTarget);
        if (want.elapsed > 0n && want.totalBorrowAssets > 0n) accruedMarkets += 1;
      });
    }

    // Guards the guard: if nothing had actually accrued at this block, every field above would
    // match trivially and the test would pass while proving nothing.
    expect(accruedMarkets, 'fixture must include an accruing market').toBeGreaterThan(0);
  });
});

/** Reads the reference lens through a plain deployless `call`, so its own accrual runs. */
async function readReferenceLens(
  client: Parameters<typeof call>[0],
  { vault, stateOverride }: { vault: Address; stateOverride?: StateOverride },
) {
  const { abi, bytecode } = VaultV1AccrualReferenceLens;
  const initcode = encodeDeployData({ abi, bytecode, args: [morpho, adaptiveCurveIrm] });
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

// Override the fee so real Blue accrual exercises fee-share minting, absent on live Base.
// `market` is mapping slot 3; the struct's third word packs lastUpdate low and fee high.
const MORPHO_MARKET_SLOT = 3n;
const FORCED_FEE = parseUnits('0.25', 18); // 25%, within Blue's MAX_FEE of 25%

function marketFeeSlot(id: Hex): Hex {
  const base = BigInt(
    keccak256(
      encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, MORPHO_MARKET_SLOT]),
    ),
  );
  return toHex(base + 2n, { size: 32 });
}

describeFork('vault-v1 read-only accrual under a non-zero market fee', () => {
  it('dilutes totalSupplyShares exactly as Blue does', async () => {
    const client = makeV1Client();

    // Take the queue from an unmodified read, then force a fee onto every market in it.
    const plain = await readReferenceLens(client, { vault: VAULT });
    const ids = plain.markets.map((m) => m.id);
    expect(ids.length).toBeGreaterThan(0);

    const slots = await Promise.all(
      ids.map(async (id) => {
        const slot = marketFeeSlot(id);
        const current = await getStorageAt(client, {
          address: morpho,
          slot,
          blockNumber: FORK_BLOCK,
        });
        // Keep lastUpdate (low 128) exactly as it is; only write the fee into the high 128.
        const lastUpdate = BigInt(current ?? '0x0') & ((1n << 128n) - 1n);
        return { slot, value: toHex((FORCED_FEE << 128n) | lastUpdate, { size: 32 }) };
      }),
    );
    const stateOverride = [{ address: morpho, stateDiff: slots }];

    const args = [{ vault: VAULT, eoa: EOA }];
    const [page, reference] = await Promise.all([
      readVaultV1Snapshots(client, {
        args,
        contracts: { morpho, adaptiveCurveIrm },
        blockNumber: FORK_BLOCK,
        stateOverride,
      }),
      readReferenceLens(client, { vault: VAULT, stateOverride }),
    ]);
    const projected = mapLensResults(args, page, { key: ({ vault }) => vault }).get(VAULT);

    let dilutedMarkets = 0;
    reference.markets.forEach((want, i) => {
      const got = projected?.markets[i];
      expect(got?.totalSupplyShares, `market ${i} totalSupplyShares`).toBe(want.totalSupplyShares);
      expect(got?.totalSupplyAssets, `market ${i} totalSupplyAssets`).toBe(want.totalSupplyAssets);
      expect(got?.vaultAssets, `market ${i} vaultAssets`).toBe(want.vaultAssets);
      // Shares actually higher than the unmodified read is the only proof the override landed. An
      // endpoint that silently ignored it would take the fee == 0 path in BOTH lenses and match
      // trivially, leaving the branch this whole case exists for unexecuted.
      const base = plain.markets[i];
      if (base && want.totalSupplyShares > base.totalSupplyShares) dilutedMarkets += 1;
    });
    expect(dilutedMarkets, 'fee override must actually mint fee shares').toBeGreaterThan(0);
  });
});

describeFork("vault-v1 fails closed when the vault is Blue's fee recipient", () => {
  it('skips the vault rather than reporting a vaultAssets it cannot compute', async () => {
    // The vault position omits projected fee shares credited to the fee recipient. Refuse that
    // observation rather than returning understated assets.
    // Morpho's `feeRecipient` is storage slot 1.
    const stateOverride = [
      {
        address: morpho,
        stateDiff: [{ slot: toHex(1n, { size: 32 }), value: toHex(BigInt(VAULT), { size: 32 }) }],
      },
    ];
    const args = [{ vault: VAULT, eoa: EOA }];

    const page = await readVaultV1Snapshots(makeV1Client(), {
      args,
      contracts: { morpho, adaptiveCurveIrm },
      blockNumber: FORK_BLOCK,
      stateOverride,
    });

    expect(page).toEqual({ results: [], skipped: [0] });
  });
});
