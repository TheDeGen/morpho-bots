import { withLenses } from '@morpho-org/viem-dlc/solidity';
import { base, createDeploylessClient, createHttpTransport, rpcEndpoints } from '@repo/kit';
import { getAddress } from 'viem';
import { getBlock } from 'viem/actions';
import { describe, expect, it } from 'vitest';

import { lenses } from '../../generated/lenses.js';
import { createConfigsClient, readConfigs } from '../../src/discovery/configs';
import { readPositions } from '../../src/positions';

const ROLLING = getAddress('0x7bfa8207b818cc0e23a7abdcbe56572fabca831f');
const BLUE_ID = '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836';
const MIDNIGHT_ID = '0x6cb9f4a081803895ee5f8cb611c9a7ad7ccadd88d8a8343f478d9e5646efecac';

const RPC_URL_8453 = process.env.RPC_URL_8453;
const NOV_27_MATURITY = 1_795_791_600n;

describe.skipIf(!RPC_URL_8453)('readConfigs against Base', () => {
  it(
    'reads opted-in configs for the Nov 27 market that the chain confirms are enabled',
    {
      timeout: 600_000,
    },
    async () => {
      const rpcUrl = RPC_URL_8453 as string;
      const client = createConfigsClient({
        chain: base,
        transport: createHttpTransport(rpcEndpoints(base, rpcUrl)),
      });
      const latest = await getBlock(client, { blockTag: 'latest' });
      const head = { number: Number(latest.number), hash: latest.hash };
      const read = () =>
        readConfigs(client, {
          deployments: [{ address: ROLLING, fromBlock: 50_830_304n }],
          blueMarkets: [BLUE_ID],
          borrowers: undefined,
          head,
        });

      const cold = performance.now();
      const result = await read();
      const coldMs = performance.now() - cold;
      const warm = performance.now();
      await read();
      console.info(
        `SetConfig scan: cold ${coldMs.toFixed(0)}ms, warm ${(performance.now() - warm).toFixed(0)}ms`,
      );

      expect(result.coverage).toBe('complete');
      if (result.coverage !== 'complete') return;
      const nov27 = result.configs.filter(({ config }) => config.midnightId === MIDNIGHT_ID);
      expect(nov27.length).toBeGreaterThan(0);

      const lens = await readPositions(
        createDeploylessClient({ chain: base, endpoints: rpcEndpoints(base, rpcUrl) }).extend(
          withLenses(lenses),
        ),
        nov27.map(({ deployment, user, config }) => ({ deployment, user, config })),
        head.hash,
      );
      expect(lens.size).toBe(nov27.length);
      for (const out of lens.values()) {
        expect(out.valid).toBe(true);
        expect(out.isConfig).toBe(true);
        expect(out.market.maturity).toBe(NOV_27_MATURITY);
      }
      expect([...lens.values()].map((out) => out.configId)).toStrictEqual(
        nov27.map(({ configId }) => configId),
      );
    },
  );
});
