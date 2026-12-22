/** A Morpho API read failed after its retries, or answered with an unexpected shape. */
export class DeskApiError extends Error {
  override readonly name = 'DeskApiError';
  /** The HTTP status, when the API answered. */
  readonly status: number | undefined;
  constructor(
    readonly path: string,
    readonly reason: string,
    options?: ErrorOptions & { status?: number },
  ) {
    super(`Morpho API read failed: ${path}: ${reason}`, options);
    this.status = options?.status;
  }
}

/** A recorded dataset is missing or malformed. */
export class DeskDatasetError extends Error {
  override readonly name = 'DeskDatasetError';
}

/** The command line named an unknown command or a malformed option. */
export class DeskUsageError extends Error {
  override readonly name = 'DeskUsageError';
}
