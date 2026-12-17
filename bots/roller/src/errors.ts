/** The roller validator's configuration is empty or malformed, so it refuses to be built. */
export class InvalidValidatorConfigError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidValidatorConfigError';
  }
}

/** A required env var is missing or malformed, so the bot refuses to start. */
export class InvalidConfigError extends Error {
  readonly code = 'invalid_config';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidConfigError';
  }
}

/** A configured deployment or Blue Market does not match the chain, so the bot refuses to start. */
export class SetupMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupMismatchError';
  }
}

/** The latest block carries no base fee, so a roll's gas cannot be priced. */
export class MissingBaseFeeError extends Error {
  constructor(chainId: number) {
    super(`chain ${chainId} reported a block without a base fee`);
    this.name = 'MissingBaseFeeError';
  }
}

/** The Morpho API failed a request or answered outside its contract; it names no URL or body. */
export class MorphoApiError extends Error {
  constructor(problem: string, options?: ErrorOptions) {
    super(`Morpho API: ${problem}`, options);
    this.name = 'MorphoApiError';
  }
}

/** The chain answered a block number with a pending block, which has no hash to read at. */
export class PendingBlockError extends Error {
  constructor() {
    super('chain returned a pending block');
    this.name = 'PendingBlockError';
  }
}

/** The configs as of a report's block could not be read completely, so the report waits. */
export class ReportConfigsError extends Error {
  constructor(reason: string) {
    super(`configs at the report block were not read: ${reason}`);
    this.name = 'ReportConfigsError';
  }
}

/** A settings record broke its schema; it names each field, never a value. */
export class InvalidSettingsError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`invalid roller settings: ${fields.join(', ')}`);
    this.name = 'InvalidSettingsError';
  }
}

/** The live kernel's account or chain is not the one its settings record. */
export class SettingsMismatchError extends Error {
  constructor(readonly field: 'account' | 'chainId') {
    super(`the live kernel's ${field} differs from its settings`);
    this.name = 'SettingsMismatchError';
  }
}

/** A journal whose graph this bot cannot rebuild. */
export class NotReplayableError extends Error {
  constructor(reason: string) {
    super(`the journal cannot be replayed: ${reason}`);
    this.name = 'NotReplayableError';
  }
}

/** A replayed graph reached for an effect, which replay never runs. */
export class ReplayEffectError extends Error {
  constructor() {
    super('a replay reached for an effect');
    this.name = 'ReplayEffectError';
  }
}
