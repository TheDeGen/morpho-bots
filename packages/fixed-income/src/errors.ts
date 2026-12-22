/** A Morpho API read failed after its retries, or answered with an unexpected shape. */
export class MorphoApiError extends Error {
  override readonly name = 'MorphoApiError';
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
