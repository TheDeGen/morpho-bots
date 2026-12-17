import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Address, Hex } from 'viem';

import { withLenses } from '@morpho-org/viem-dlc/solidity';
import { base, createDeploylessClient, rpcEndpoints } from '@repo/kit';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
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

import type { RollingConfig } from '../src/discovery/configs';
import type { LensOut } from '../src/positions';

import { lenses } from '../generated/lenses.js';
import { configIdOf, configKey } from '../src/discovery/configs';
import { readPositions } from '../src/positions';
import { BlueFixture, MidnightFixture, RollingFixture } from './generated/index.js';

/** Anvil's published development key #0. */
const DEPLOYER = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const CREATED: Hex = `0x${'00'.repeat(31)}01`;
const GAS_BURNER: Hex = `0x${'00'.repeat(31)}02`;
const SINGLE = getAddress(`0x${'a1'.repeat(20)}`);
const DOUBLE = getAddress(`0x${'a2'.repeat(20)}`);
const NO_CODE = getAddress(`0x${'a3'.repeat(20)}`);

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;

const config = (midnightId: Hex): RollingConfig => ({
  midnightId,
  blueId: `0x${'b1'.repeat(32)}`,
  start: 1_795_770_000n,
  end: 1_795_791_600n,
  incentiveAtStart: 0n,
  incentiveAtEnd: 1n,
  minRollableAssets: maxUint256,
});

/** The row the lens serves for an input it cannot read. */
const INVALID: LensOut = {
  valid: false,
  isConfig: false,
  locked: false,
  midnightAuthorized: false,
  blueAuthorized: false,
  blockTimestamp: 0n,
  configId: `0x${'00'.repeat(32)}`,
  debt: 0n,
  collateralBitmap: 0n,
  collateral: 0n,
  blueLiquidity: 0n,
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
  blueMarketParams: {
    loanToken: zeroAddress,
    collateralToken: zeroAddress,
    oracle: zeroAddress,
    irm: zeroAddress,
    lltv: 0n,
  },
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

describe.skipIf(!hasAnvil)('readPositions through the deployless envelope on anvil', () => {
  let anvil: ChildProcess;
  let rpcUrl: string;
  let test: ReturnType<typeof testClientOf>;
  let midnight: Address;
  let blue: Address;
  let rolling: Address;
  let blockHash: Hex;

  const testClientOf = (url: string) =>
    createTestClient({ chain: base, mode: 'anvil', transport: http(url), account: DEPLOYER })
      .extend(publicActions)
      .extend(walletActions);
  const lensClient = () =>
    createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, rpcUrl) }).extend(
      withLenses(lenses),
    );
  const deploy = async (
    fixture: { abi: readonly unknown[]; bytecode: Hex },
    args: readonly unknown[] = [],
  ) => {
    const hash = await test.deployContract({
      abi: fixture.abi,
      bytecode: fixture.bytecode,
      args,
    });
    const { contractAddress } = await test.waitForTransactionReceipt({ hash });
    return getAddress(contractAddress!);
  };
  const send = async (
    call: Readonly<{
      to: Address;
      abi: readonly unknown[];
      functionName: string;
      args: readonly unknown[];
    }>,
  ) =>
    test.waitForTransactionReceipt({
      hash: await test.writeContract({ ...call, address: call.to }),
    });
  const input = (user: Address, midnightId: Hex, deployment: Address = rolling) => ({
    deployment,
    user,
    config: config(midnightId),
  });
  const keyOf = (item: ReturnType<typeof input>) =>
    configKey(item.deployment, item.user, configIdOf(item.config));

  beforeAll(async () => {
    const port = await freePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    anvil = spawn('anvil', ['--port', String(port), '--chain-id', String(base.id), '--silent'], {
      stdio: 'ignore',
    });
    test = testClientOf(rpcUrl);
    const deadline = Date.now() + 30_000;
    while (
      !(await test.getBlockNumber().then(
        () => true,
        () => false,
      ))
    ) {
      if (anvil.exitCode !== null || Date.now() > deadline) throw new Error('anvil did not start');
      await sleep(100);
    }
    midnight = await deploy(MidnightFixture);
    blue = await deploy(BlueFixture);
    rolling = await deploy(RollingFixture, [midnight, blue]);
    await send({
      to: midnight,
      abi: MidnightFixture.abi,
      functionName: 'setCollateralBitmap',
      args: [SINGLE, 0b100n],
    });
    await send({
      to: midnight,
      abi: MidnightFixture.abi,
      functionName: 'setCollateralBitmap',
      args: [DOUBLE, 0b110n],
    });
    await test.mine({ blocks: 1 });
    ({ hash: blockHash } = await test.getBlock());
  }, 60_000);

  afterAll(() => {
    anvil?.kill();
  });

  it('reads no collateral amount when more than one collateral is activated', async () => {
    const item = input(DOUBLE, CREATED);
    const out = (await readPositions(lensClient(), [item], blockHash)).get(keyOf(item));
    expect(out).toMatchObject({
      valid: true,
      isConfig: false,
      collateralBitmap: 0b110n,
      collateral: 0n,
    });
  });

  it('serves a deployment it cannot read as an invalid row beside a valid one', async () => {
    const bad = input(SINGLE, CREATED, NO_CODE);
    const good = input(SINGLE, CREATED);
    const read = await readPositions(lensClient(), [bad, good], blockHash);
    expect(read.get(keyOf(bad))).toStrictEqual(INVALID);
    expect(read.get(keyOf(good))?.valid).toBe(true);
  });

  it('fails the whole read when an element runs out of gas, rather than serving it as invalid', async () => {
    await expect(
      readPositions(lensClient(), [input(SINGLE, CREATED), input(SINGLE, GAS_BURNER)], blockHash),
    ).rejects.toThrow(/mapLensResults: the lens skipped 1 of 2 items/);
  }, 60_000);
});
