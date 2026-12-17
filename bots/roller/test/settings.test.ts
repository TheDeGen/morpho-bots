import type { Data } from '@repo/engine';

import { decode, encode } from '@repo/engine';
import { TRANSACTION_KERNEL_RESERVATIONS } from '@repo/kit';
import { tryCatch } from '@repo/utils';
import { getAddress, maxUint128, parseEther, parseGwei, stringify } from 'viem';
import { describe, expect, it } from 'vitest';

import { InvalidSettingsError } from '../src/errors';
import { rollerAccount } from '../src/kernel';
import { parseRollerSettings, rollerSettings } from '../src/settings';
import { BASE_ENV, BLUE_ID, checkedConfig, ROLLING, SCHEDULE, USDC } from './fixtures';
import { testSettings } from './scenario/bot';

const config = checkedConfig();
const account = rollerAccount(config).address;

describe('rollerSettings', () => {
  it('records what the live run builds its graph and kernel from, and survives the journal codec', () => {
    const settings = rollerSettings(config, { account, runId: 'lq7f-0a1b2c3d' });
    expect(settings).toStrictEqual({
      runId: 'lq7f-0a1b2c3d',
      chainId: 8453,
      account,
      midnight: config.midnight,
      blue: config.blue,
      deployments: [
        {
          address: ROLLING,
          codeHash: '0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847',
          fromBlock: 50_830_304n,
        },
      ],
      blueMarkets: [BLUE_ID],
      schedule: SCHEDULE,
      minDebts: [{ loanToken: USDC, assets: 0n }],
      morphoApiOrigin: 'https://api.morpho.org',
      kernel: {
        maxFeePerGasWei: parseGwei('1'),
        maxSpendWei: parseEther('0.001'),
        maxGasLimit: 2_000_000n,
        finality: 'safe',
        enrollment: 'enrolled',
      },
      timing: {
        configsEveryMs: 180_000,
        configsValidMs: 600_000,
        positionsValidMs: 15_000,
        reportsEveryMs: 30_000,
      },
      listingMaxAgeMs: 600_000,
      maxReservations: TRANSACTION_KERNEL_RESERVATIONS,
      backoff: config.backoff,
    });
    expect(parseRollerSettings(decode(encode(settings as Data)))).toStrictEqual(settings);
  });

  it('records the borrower scope when one is set, and survives the journal codec with it', () => {
    const borrower = getAddress('0x7d33e3565381147a60985107965c88a54fb658ab');
    const settings = rollerSettings(
      { ...config, borrowers: [borrower] },
      { account, runId: 'run' },
    );
    expect(settings.borrowers).toStrictEqual([borrower]);
    expect(parseRollerSettings(decode(encode(settings as Data)))).toStrictEqual(settings);
  });

  it('carries no key, API key, screening credential, policy or blocklist, or RPC URL', () => {
    const recorded = stringify(
      encode(rollerSettings(config, { account, runId: 'run' })),
    ).toLowerCase();
    for (const secret of [
      BASE_ENV.ROLLER_PRIVATE_KEY,
      BASE_ENV.ROLLER_PRIVATE_KEY.slice(2),
      BASE_ENV.MORPHO_API_KEY,
      BASE_ENV.HYPERNATIVE_CLIENT_ID,
      BASE_ENV.HYPERNATIVE_CLIENT_SECRET,
      BASE_ENV.HYPERNATIVE_POLICY_ID,
      BASE_ENV.INCIDENT_BLOCKLIST,
      'mainnet.example',
      'mainnet-secret',
      'rpc-secret',
      'rpc-key',
      'fallback-secret',
      'base.example',
      'base-fallback.example',
    ])
      expect(recorded).not.toContain(secret.toLowerCase());
  });

  it('records only the API origin, so a credential in its path never reaches the journal', () => {
    const settings = rollerSettings(
      { ...config, morphoApiUrl: 'https://gateway.example/token/secret-key/markets' },
      { account, runId: 'run' },
    );
    expect(settings.morphoApiOrigin).toBe('https://gateway.example');
    expect(stringify(encode(settings as Data))).not.toContain('secret-key');
  });

  it('refuses an API origin that is not https', () => {
    expect(() =>
      rollerSettings(
        { ...config, morphoApiUrl: 'http://api.morpho.org' },
        { account, runId: 'run' },
      ),
    ).toThrow(new InvalidSettingsError(['morphoApiOrigin']));
  });
});

describe('parseRollerSettings', () => {
  it('refuses unknown fields, at any depth, by name', () => {
    const settings = testSettings();
    expect(() =>
      parseRollerSettings({
        ...settings,
        privateKey: 'secret',
        kernel: { ...settings.kernel, rpcUrl: 'secret' },
        timing: { ...settings.timing, apiKey: 'secret' },
      }),
    ).toThrow(new InvalidSettingsError(['kernel.rpcUrl', 'timing.apiKey', 'privateKey']));
  });

  it('refuses a schedule out of order or past a day, as the env would', () => {
    const settings = testSettings();
    for (const schedule of [
      { leadSeconds: 3_600, warnSeconds: 3_600, pageSeconds: 0 },
      { leadSeconds: 3_600, warnSeconds: 18_000, pageSeconds: 3_600 },
      { leadSeconds: 3_600, warnSeconds: 86_401, pageSeconds: 0 },
    ])
      expect(() => parseRollerSettings({ ...settings, schedule })).toThrow(
        new InvalidSettingsError([
          schedule.warnSeconds > 86_400 ? 'schedule.warnSeconds' : 'schedule',
        ]),
      );
  });

  it('refuses two floors for one loan token, or one above any Midnight debt', () => {
    const settings = testSettings();
    const [floor] = settings.minDebts;
    expect(() =>
      parseRollerSettings({ ...settings, minDebts: [floor, { ...floor, assets: 1n }] }),
    ).toThrow(new InvalidSettingsError(['minDebts']));
    expect(() =>
      parseRollerSettings({ ...settings, minDebts: [{ ...floor, assets: maxUint128 + 1n }] }),
    ).toThrow(new InvalidSettingsError(['minDebts.0.assets']));
  });

  it('refuses missing and malformed fields, naming each and echoing no value', () => {
    const { listingMaxAgeMs: _, ...settings } = testSettings();
    const { error } = tryCatch(() =>
      parseRollerSettings({
        ...settings,
        runId: 'has a secret-value in it',
        account: '0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb',
        deployments: [],
        blueMarkets: [BLUE_ID.toUpperCase()],
        kernel: { ...settings.kernel, maxSpendWei: 0n },
        backoff: { baseBlocks: 1, maxBlocks: Number(2n ** 60n) },
      }),
    );
    expect(error).toStrictEqual(
      new InvalidSettingsError([
        'runId',
        'account',
        'deployments',
        'blueMarkets.0',
        'kernel.maxSpendWei',
        'listingMaxAgeMs',
        'backoff.maxBlocks',
      ]),
    );
    expect(error?.message).not.toMatch(/secret|0x/);
  });
});
