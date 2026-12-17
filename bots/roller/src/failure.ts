import { rpcFailureCode } from '@repo/kit';

import {
  MorphoApiError,
  PendingBlockError,
  ReportConfigsError,
  SetupMismatchError,
} from './errors';

const FAILURE_CODES = [
  [MorphoApiError, 'morpho_api_failed'],
  [ReportConfigsError, 'configs_unread'],
  [PendingBlockError, 'pending_block'],
  [SetupMismatchError, 'setup_mismatch'],
] as const;

/** A failed read's cause, by its error's class alone, so no error text reaches the log. */
export const failureCode = (error: unknown) =>
  FAILURE_CODES.find(([type]) => error instanceof type)?.[1] ?? rpcFailureCode(error);
