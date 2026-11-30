export const retryableTransportExitCode = 75;

export interface RuntimeExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Raised only when the child exited with the dedicated transport-failure code. */
export class RuntimeTransportExitError extends Error {
  constructor() {
    super("Runtime exited after a retryable transport failure");
  }
}
