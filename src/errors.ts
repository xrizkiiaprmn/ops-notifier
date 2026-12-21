import type { SendFailureError } from './types.js';

export interface WaSendErrorOptions {
  /**
   * Whether another attempt has a reasonable chance to succeed.
   * Server NACKs (e.g. account restricted, invalid recipient) are not retryable.
   */
  retryable: boolean;
  /** Status/error code reported by WhatsApp or Baileys, for logs only. */
  serverCode?: string;
}

/**
 * Typed failure for a single send attempt. `code` is what the HTTP API
 * reports to the caller; `retryable` is only used internally by the retry loop.
 */
export class WaSendError extends Error {
  readonly code: SendFailureError;
  readonly retryable: boolean;
  readonly serverCode?: string;

  constructor(code: SendFailureError, message: string, options: WaSendErrorOptions) {
    super(message);
    this.name = 'WaSendError';
    this.code = code;
    this.retryable = options.retryable;
    if (options.serverCode !== undefined) {
      this.serverCode = options.serverCode;
    }
  }
}

/** Extracts safe-to-log fields from an unknown error (no request bodies, no tokens). */
export function describeError(err: unknown): { name: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { name: typeof err, message: String(err) };
}
