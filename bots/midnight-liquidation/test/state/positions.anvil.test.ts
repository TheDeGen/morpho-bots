import type { ChildProcess } from 'node:child_process';
import type { Address, Hex } from 'viem';

import { withLenses } from '@morpho-org/viem-dlc/solidity';
import { base, createDeploylessClient, rpcEndpoints } from '@repo/kit';
import { lensKey } from '@repo/utils';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createTestClient,
  getAddress,
  http,
  maxUint256,
  publicActions,
  walletActions,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Market } from '../../src/execution/encode-call';
import type { LensInput, LensOut } from '../../src/state/positions';

import { lenses } from '../../generated/lenses.js';
import { fetchMidnightPositions } from '../../src/state/positions';
import { MockMidnight, MockOracle, RevertingGate } from '../generated/index.js';

// See docs/CONVENTIONS.md#anvil-ports.
const PORT = 8557;
const RPC = `http://127.0.0.1:${PORT}`;
/** Anvil's first published development key. */
const DEPLOYER = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const EXECUTOR = getAddress(`0x${'e0'.repeat(20)}`);
const NO_CODE = getAddress(`0x${'de'.repeat(20)}`);
const TOKEN = getAddress(`0x${'70'.repeat(20)}`);
const WAD = 10n ** 18n;
const PRICE_SCALE = 10n ** 36n;

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;
const chain = createTestClient({ chain: base, mode: 'anvil', transport: http(RPC) })
  .extend(publicActions)
  .extend(walletActions);
const client = createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, RPC) }).extend(
  withLenses(lenses),
);

const id = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const borrower = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);

const deploy = async (
  artifact: { abi: readonly unknown[]; bytecode: Hex },
  args: readonly unknown[],
): Promise<Address> => {
  const hash = await chain.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode,
    args,
    account: DEPLOYER,
  });
  const { contractAddress } = await chain.waitForTransactionReceipt({ hash });
  return getAddress(contractAddress!);
};

/** What the lens served for a pair it could not price: every field zeroed. */
const UNPRICEABLE: LensOut = {
  valid: false,
  hasDebt: false,
  healthy: false,
  locked: false,
  gateAllows: false,
  blockTimestamp: 0n,
  debt: 0n,
  maxDebt: 0n,
  badDebt: 0n,
  activatedBitmap: 0n,
  collaterals: [],
  market: {
    chainId: 0n,
    midnight: zeroAddress,
    loanToken: zeroAddress,
    collateralParams: [],
    maturity: 0n,
    rcfThreshold: 0n,
    enterGate: zeroAddress,
    liquidatorGate: zeroAddress,
  },
};

describe.skipIf(!hasAnvil)(
  'readMidnightPositions through the envelope on a local chain',
  { timeout: 60_000 },
  () => {
    let anvil: ChildProcess | undefined;
    let midnight: Address;
    const oracles: Record<string, Address> = {};
    let priced: Market;

    const market = (
      collaterals: readonly { oracle: Address; lltv: bigint; cursor: bigint }[],
      liquidatorGate: Address = zeroAddress,
    ): Market => ({
      chainId: BigInt(base.id),
      midnight,
      loanToken: TOKEN,
      collateralParams: collaterals.map(({ oracle, lltv, cursor }) => ({
        token: TOKEN,
        lltv,
        liquidationCursor: cursor,
        oracle,
      })),
      maturity: 2_000_000_000n,
      rcfThreshold: 10n ** 30n,
      enterGate: zeroAddress,
      liquidatorGate,
    });
    const setMarket = async (n: number, value: Market) => {
      await chain.waitForTransactionReceipt({
        hash: await chain.writeContract({
          address: midnight,
          abi: MockMidnight.abi,
          functionName: 'setMarket',
          args: [id(n), value],
          account: DEPLOYER,
        }),
      });
    };
    const setPosition = async (n: number, debt: bigint, amounts: readonly bigint[]) =>
      chain.waitForTransactionReceipt({
        hash: await chain.writeContract({
          address: midnight,
          abi: MockMidnight.abi,
          functionName: 'setPosition',
          args: [id(n), borrower(n), debt, false, amounts],
          account: DEPLOYER,
        }),
      });

    const pair = (n: number): LensInput => ({ id: id(n), borrower: borrower(n), caller: EXECUTOR });
    const read = async (ns: readonly number[]) =>
      fetchMidnightPositions(client, midnight, { pairs: ns.map(pair) });
    const rowOf = (rows: Awaited<ReturnType<typeof read>>, n: number) =>
      rows.get(lensKey(id(n), borrower(n)));

    beforeAll(async () => {
      anvil = spawn('anvil', ['--port', String(PORT), '--chain-id', String(base.id)], {
        stdio: 'ignore',
      });
      for (let attempt = 0; ; attempt++) {
        if (
          await chain.getChainId().then(
            () => true,
            () => false,
          )
        )
          break;
        if (attempt > 100) throw new Error('anvil did not start');
        await sleep(100);
      }
      midnight = await deploy(MockMidnight, []);
      oracles.par = await deploy(MockOracle, [PRICE_SCALE, false]);
      oracles.half = await deploy(MockOracle, [PRICE_SCALE / 2n, false]);
      oracles.overflows = await deploy(MockOracle, [maxUint256, false]);
      oracles.burnsGas = await deploy(MockOracle, [0n, true]);
      const revertingGate = await deploy(RevertingGate, []);

      const cursor = 250_000_000_000_000_000n;
      const lltv = 860_000_000_000_000_000n;
      // 1: two priced slots, no gate, under water.
      priced = market([
        { oracle: oracles.par, lltv, cursor },
        { oracle: oracles.half, lltv: 945_000_000_000_000_000n, cursor },
      ]);
      await setMarket(1, priced);
      await setPosition(1, 3_000n * WAD, [1_000n * WAD, 2_000n * WAD]);
      // 2: no market at that id.
      // 4: the oracle's price overflows the lens's own arithmetic.
      await setMarket(4, market([{ oracle: oracles.overflows, lltv, cursor }]));
      await setPosition(4, WAD, [WAD]);
      // 5: a bit past the market's collateral list, an out-of-bounds index in the lens.
      await setMarket(5, market([{ oracle: oracles.par, lltv, cursor }]));
      await setPosition(5, WAD, [WAD]);
      await chain.waitForTransactionReceipt({
        hash: await chain.writeContract({
          address: midnight,
          abi: MockMidnight.abi,
          functionName: 'setBitmap',
          args: [id(5), borrower(5), 0b11n],
          account: DEPLOYER,
        }),
      });
      // 7: a gate that reverts; 8: a gate with no code.
      for (const [n, gate] of [
        [7, revertingGate],
        [8, NO_CODE],
      ] as const) {
        await setMarket(n, market([{ oracle: oracles.par, lltv, cursor }], gate));
        await setPosition(n, 2n * WAD, [WAD]);
      }
      // 11: the oracle burns every unit of gas it is given.
      await setMarket(11, market([{ oracle: oracles.burnsGas, lltv, cursor }]));
      await setPosition(11, WAD, [WAD]);
      // 14: the highest slot's price overflows before the lower slot's oracle burns its gas.
      await setMarket(
        14,
        market([
          { oracle: oracles.burnsGas, lltv, cursor },
          { oracle: oracles.overflows, lltv, cursor },
        ]),
      );
      await setPosition(14, WAD, [WAD, WAD]);
    });

    afterAll(() => {
      anvil?.kill('SIGKILL');
    });

    it('reads a priced position as liquidate computes it, slots in descending market index', async () => {
      const out = rowOf(await read([1]), 1);
      expect(out).toStrictEqual({
        valid: true,
        hasDebt: true,
        healthy: false,
        locked: false,
        gateAllows: true,
        blockTimestamp: out?.blockTimestamp,
        debt: 3_000n * WAD,
        // 1,000 at par × 86% plus 2,000 at half × 94.5%.
        maxDebt: 1_805n * WAD,
        // 3,000 less each slot's value divided by its maxLif, each rounded up.
        badDebt: 1_048_749_999_999_999_999_358n,
        activatedBitmap: 0b11n,
        collaterals: [
          {
            index: 1,
            amt: 2_000n * WAD,
            price: PRICE_SCALE / 2n,
            maxLif: 1_013_941_698_352_344_740n,
            lltv: 945_000_000_000_000_000n,
          },
          {
            index: 0,
            amt: 1_000n * WAD,
            price: PRICE_SCALE,
            maxLif: 1_036_269_430_051_813_471n,
            lltv: 860_000_000_000_000_000n,
          },
        ],
        market: priced,
      });
    });

    it('serves every input it cannot price as an unpriceable row beside a priced one', async () => {
      // A Midnight call that reverts, the lens's own arithmetic, a slot past the collateral list, and
      // a gate whose answer can't be decoded: four branches the self-call turns into rows.
      const unpriceable = [2, 4, 5, 8];
      const rows = await read([1, ...unpriceable]);
      expect(rowOf(rows, 1)?.valid).toBe(true);
      for (const n of unpriceable) expect(rowOf(rows, n), `pair ${n}`).toStrictEqual(UNPRICEABLE);
    });

    it('serves a panic in the first pass as unpriceable before an oracle that burns its gas', async () => {
      expect(rowOf(await read([14]), 14)).toStrictEqual(UNPRICEABLE);
    });

    it('reads a reverting gate as gateAllows=false on an otherwise priced row', async () => {
      const out = rowOf(await read([7]), 7);
      expect(out?.valid).toBe(true);
      expect(out?.gateAllows).toBe(false);
    });

    it('fails the read when an oracle runs out of gas, rather than serving it unpriceable', async () => {
      await expect(read([1, 11])).rejects.toThrow('mapLensResults: the lens skipped 1 of 2 items');
    });
  },
);
