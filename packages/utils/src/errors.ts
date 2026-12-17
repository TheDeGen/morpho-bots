export class ErrorWithShortMessage extends Error {
  shortMessage: string;

  constructor(message: string, shortMessage: string) {
    super(message);
    this.shortMessage = shortMessage;

    Object.setPrototypeOf(this, ErrorWithShortMessage.prototype);
  }
}

/** A request loop was ended by its abort signal, not by the request's own failure. */
export class RequestAbortedError extends Error {
  constructor(label: string) {
    super(`${label} aborted`);
    this.name = 'RequestAbortedError';
  }
}
