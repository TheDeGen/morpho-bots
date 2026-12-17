import type { ChildProcess } from 'node:child_process';
import type { Address, Hex } from 'viem';

import { withLenses } from '@morpho-org/viem-dlc/solidity';
import { base, createDeploylessClient, rpcEndpoints } from '@repo/kit';
import { lensKey } from '@repo/utils';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  createWalletClient,
  getAddress,
  http,
  maxUint256,
  publicActions,
  toHex,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MarketParams } from '../../src/market';
import type { LensInput } from '../../src/state/lens';

import { lenses } from '../../generated/lenses.js';
import { marketId } from '../../src/market';
import { readBlueLiquidationLens } from '../../src/state/lens';
import { DependencyFixture, MorphoFixture } from '../generated/index.js';

// Drives the lens through viem-dlc's real envelope on a local chain, against a Morpho stand-in whose
// state the test writes, and oracles and IRMs that answer or misbehave on demand.

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

/** Anvil's first published development key. */
const DEPLOYER = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const ANSWER = 0n;
const BURN_GAS = 1n;

const LLTV = 860_000_000_000_000_000n;
const ELAPSED = 3_600n;
/** 10% APR per second, WAD-scaled. */
const RATE = 3_170_979_198n;
const LOAN = getAddress(`0x${'10'.repeat(20)}`);
const COLLATERAL = getAddress(`0x${'20'.repeat(20)}`);
const BORROWER = getAddress(`0x${'30'.repeat(20)}`);

const market = {
  totalSupplyAssets: 2_000_000n * 10n ** 6n,
  totalSupplyShares: 2_000_000n * 10n ** 12n,
  totalBorrowAssets: 1_000_000n * 10n ** 6n,
  totalBorrowShares: 1_000_000n * 10n ** 12n,
  fee: 0n,
};
const position = { supplyShares: 0n, borrowShares: 1_000n * 10n ** 12n, collateral: 10n ** 18n };
/**
 * After an hour at {@link RATE}, the borrower owes 1,000.011416 loan units, rounded up. At 86% LLTV,
 * this price lets one collateral unit back exactly that, rounded down, so the position is healthy.
 */
const PRICE = 1_162_803_973n * 10n ** 18n;
/** One unit of price less backs 1,000.011415: short by the last rounded-up unit, so liquidatable. */
const UNHEALTHY_PRICE = 1_162_803_972n * 10n ** 18n;

const INVALID = {
  valid: false,
  hasDebt: false,
  healthy: false,
  blockTimestamp: 0n,
  borrowShares: 0n,
  collateral: 0n,
  accruedTotalBorrowAssets: 0n,
  totalBorrowShares: 0n,
  collateralPrice: 0n,
  lltv: 0n,
};

const startAnvil = async () => {
  const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--chain-id', `${base.id}`], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: anvil.stdout })) {
    const listening = /Listening on (\S+)/.exec(line);
    if (listening) return { anvil, url: `http://${listening[1]}` };
  }
  throw new Error('anvil exited before listening');
};

describe.skipIf(!hasAnvil)('the liquidation lens through the envelope', { timeout: 60_000 }, () => {
  let anvil: ChildProcess | undefined;
  let url: string;
  let morpho: Address;
  let blockHash: Hex;
  let blockTimestamp: bigint;
  const pairs: Record<string, LensInput> = {};

  const lensClient = () =>
    createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, url) }).extend(
      withLenses(lenses),
    );

  beforeAll(async () => {
    ({ anvil, url } = await startAnvil());
    const wallet = createWalletClient({
      account: DEPLOYER,
      chain: base,
      transport: http(url),
    }).extend(publicActions);
    const deploy = async ({ abi, bytecode }: { abi: readonly unknown[]; bytecode: Hex }) => {
      const hash = await wallet.deployContract({ abi, bytecode });
      const { contractAddress } = await wallet.waitForTransactionReceipt({ hash });
      if (!contractAddress) throw new Error('fixture not deployed');
      return contractAddress;
    };
    const dependency = async (mode: bigint, value: bigint) => {
      const address = await deploy(DependencyFixture);
      await wallet.waitForTransactionReceipt({
        hash: await wallet.writeContract({
          address,
          abi: DependencyFixture.abi,
          functionName: 'set',
          args: [mode, value],
        }),
      });
      return address;
    };

    morpho = await deploy(MorphoFixture);
    const irm = await dependency(ANSWER, RATE);
    const readAt = (await wallet.getBlock()).timestamp + 1_000n;
    const lastUpdate = readAt - ELAPSED;

    const seed = async (name: string, oracle: Address, marketIrm: Address = irm) => {
      const params: MarketParams = {
        loanToken: LOAN,
        collateralToken: COLLATERAL,
        oracle,
        irm: marketIrm,
        lltv: LLTV,
      };
      const id = marketId(params);
      await wallet.waitForTransactionReceipt({
        hash: await wallet.writeContract({
          address: morpho,
          abi: MorphoFixture.abi,
          functionName: 'setMarket',
          args: [id, { ...market, lastUpdate }],
        }),
      });
      await wallet.waitForTransactionReceipt({
        hash: await wallet.writeContract({
          address: morpho,
          abi: MorphoFixture.abi,
          functionName: 'setPosition',
          args: [id, BORROWER, position],
        }),
      });
      pairs[name] = { params, borrower: BORROWER };
    };

    await seed('healthy', await dependency(ANSWER, PRICE));
    await seed('unhealthy', await dependency(ANSWER, UNHEALTHY_PRICE));
    await seed('oracle has no code', getAddress(`0x${'40'.repeat(20)}`));
    await seed('price overflows the health check', await dependency(ANSWER, maxUint256));
    await seed('oracle runs out of gas', await dependency(BURN_GAS, 0n));
    const healthy = pairs.healthy!;
    pairs['uncreated market'] = { ...healthy, params: { ...healthy.params, oracle: zeroAddress } };

    await wallet.request({ method: 'evm_setNextBlockTimestamp', params: [toHex(readAt)] } as never);
    await wallet.request({ method: 'evm_mine', params: [] } as never);
    ({ hash: blockHash, timestamp: blockTimestamp } = await wallet.getBlock());
  });

  afterAll(async () => {
    anvil?.kill('SIGKILL');
  });

  const read = (names: readonly string[]) =>
    readBlueLiquidationLens(lensClient(), morpho, {
      pairs: names.map((name) => pairs[name]!),
      blockHash,
    });
  const rowOf = (rows: Awaited<ReturnType<typeof read>>, name: string) => {
    const { params, borrower } = pairs[name]!;
    return rows.get(lensKey(marketId(params), borrower));
  };

  it('accrues the debt an hour forward and judges health as Blue does', async () => {
    const reading = {
      valid: true,
      hasDebt: true,
      blockTimestamp,
      borrowShares: position.borrowShares,
      collateral: position.collateral,
      accruedTotalBorrowAssets: 1_000_011_415_590n,
      totalBorrowShares: market.totalBorrowShares,
      lltv: LLTV,
    };
    const rows = await read(['healthy', 'unhealthy']);
    expect(rowOf(rows, 'healthy')).toEqual({
      ...reading,
      healthy: true,
      collateralPrice: PRICE,
      params: pairs.healthy!.params,
    });
    expect(rowOf(rows, 'unhealthy')).toEqual({
      ...reading,
      healthy: false,
      collateralPrice: UNHEALTHY_PRICE,
      params: pairs.unhealthy!.params,
    });
  });

  // An external call that fails, the lens's own arithmetic, and its own `require`: three branches
  // of the body the self-call turns into valid=false rows.
  const unpriceable = [
    'oracle has no code',
    'price overflows the health check',
    'uncreated market',
  ];

  it('serves every input it cannot price as valid=false, in the same read as priceable ones', async () => {
    const rows = await read(['healthy', ...unpriceable]);
    expect(rows.size).toBe(1 + unpriceable.length);
    expect(rowOf(rows, 'healthy')?.valid).toBe(true);
    for (const name of unpriceable) {
      expect(rowOf(rows, name), name).toEqual({ ...INVALID, params: pairs[name]!.params });
    }
  });

  it('skips a position whose oracle runs out of gas rather than serving it as invalid', async () => {
    await expect(read(['healthy', 'oracle runs out of gas'])).rejects.toThrow(
      'mapLensResults: the lens skipped 1 of 2 items (indices 1)',
    );
  });
});
