import { LEAK_URL, poisoned, SECRET } from '@repo/kit/testing';
import { HttpRequestError } from 'viem';
import { describe, expect, it } from 'vitest';

import { MorphoApiError, PendingBlockError, ReportConfigsError } from '../src/errors';
import { failureCode } from '../src/failure';

describe('failureCode', () => {
  it.each([
    {
      failure: 'a Morpho API failure',
      error: poisoned(new MorphoApiError(`refused ${SECRET}`)),
      code: 'morpho_api_failed',
    },
    {
      failure: 'an unread report configs read',
      error: poisoned(new ReportConfigsError(`refused ${SECRET}`)),
      code: 'configs_unread',
    },
    {
      failure: 'a pending block',
      error: poisoned(new PendingBlockError()),
      code: 'pending_block',
    },
    {
      failure: 'a failed RPC call',
      error: poisoned(new HttpRequestError({ url: LEAK_URL, details: `refused ${SECRET}` })),
      code: 'rpc_failed',
    },
    {
      failure: 'any other error',
      error: poisoned(new Error(`refused ${SECRET}`)),
      code: 'unknown',
    },
  ])('names $failure by its class alone', ({ error, code }) => {
    expect(failureCode(error)).toBe(code);
  });
});
