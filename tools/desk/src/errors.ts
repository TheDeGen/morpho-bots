/** A recorded dataset is missing or malformed. */
export class DeskDatasetError extends Error {
  override readonly name = 'DeskDatasetError';
}

/** The command line named an unknown command or a malformed option. */
export class DeskUsageError extends Error {
  override readonly name = 'DeskUsageError';
}
