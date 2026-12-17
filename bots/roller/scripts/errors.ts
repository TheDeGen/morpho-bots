/** Signals that the production bundle could not be produced. */
export class BundleFailedError extends Error {
  constructor(readonly detail: string) {
    super(`Bundle failed: ${detail}`);
    this.name = 'BundleFailedError';
  }
}
