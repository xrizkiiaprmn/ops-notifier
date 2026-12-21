import type { Logger } from 'pino';
import { describeError, WaSendError } from './errors.js';
import { buildIdempotencyKey, type IdempotencyStore } from './idempotency.js';
import { Mutex } from './mutex.js';
import type {
  FallbackOutcome,
  NotificationSender,
  SendFailureError,
  SendFailureResponse,
  SendOutcome,
  SendRequestInput,
  SendSuccessResponse,
  TelegramPort,
  WhatsAppTransport,
} from './types.js';

export interface SendInput {
  /** Group JID. Already validated and defaulted by the HTTP layer. */
  to: string;
  message: string;
  ticketId?: string;
}

/** The subset of the WhatsApp transport the send pipeline needs. */
export type SendTransport = Pick<WhatsAppTransport, 'getStatus' | 'sendComposing' | 'sendText'>;

export interface SendServiceOptions {
  transport: SendTransport;
  telegram: TelegramPort;
  idempotency: IdempotencyStore<SendSuccessResponse>;
  logger: Logger;
  /** Total budget of one request, from arrival to response (queue + composing + retries + ack). */
  sendTimeoutMs: number;
  /** Minimum quiet time between two actual send attempts. */
  minGapMs: number;
  /** Maximum number of retries after the first failed attempt. */
  maxRetries: number;
  /** Random composing delay, default 1000-2000 ms. */
  composeDelayMs?: () => number;
  /** Random delay between retries, default 1000-2000 ms. */
  retryDelayMs?: () => number;
  /** Do not start another attempt unless at least this much budget remains after the retry delay. */
  minAttemptBudgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const HTTP_STATUS_BY_ERROR: Record<SendFailureError, number> = {
  whatsapp_disconnected: 503,
  send_timeout: 504,
  send_error: 502,
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 1000-2000 ms, as required for both composing and retry delays. */
const defaultHumanDelayMs = (): number => 1_000 + Math.floor(Math.random() * 1_001);

/**
 * Synchronous, single-flight notification pipeline:
 *
 *   idempotency check -> mutex -> re-check -> MIN_GAP_MS -> composing 1-2s
 *   -> send (+ retries 1-2s apart, bounded by the deadline) -> ack -> cache
 *
 * A request holds the mutex for its whole send, so concurrent requests are
 * processed strictly one after another and each gets its own response.
 */
export class SendService implements NotificationSender {
  private readonly transport: SendTransport;
  private readonly telegram: TelegramPort;
  private readonly idempotency: IdempotencyStore<SendSuccessResponse>;
  private readonly logger: Logger;
  private readonly sendTimeoutMs: number;
  private readonly minGapMs: number;
  private readonly maxRetries: number;
  private readonly composeDelayMs: () => number;
  private readonly retryDelayMs: () => number;
  private readonly minAttemptBudgetMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private readonly mutex = new Mutex();
  /** When the most recent actual send attempt finished (success or failure). */
  private lastSendFinishedAt: number | null = null;
  private lastSentAt: string | null = null;

  constructor(options: SendServiceOptions) {
    this.transport = options.transport;
    this.telegram = options.telegram;
    this.idempotency = options.idempotency;
    this.logger = options.logger;
    this.sendTimeoutMs = options.sendTimeoutMs;
    this.minGapMs = options.minGapMs;
    this.maxRetries = options.maxRetries;
    this.composeDelayMs = options.composeDelayMs ?? defaultHumanDelayMs;
    this.retryDelayMs = options.retryDelayMs ?? defaultHumanDelayMs;
    this.minAttemptBudgetMs = options.minAttemptBudgetMs ?? 500;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  /** ISO-8601 time of the last successful send in this process, or null. */
  getLastSentAt(): string | null {
    return this.lastSentAt;
  }

  async send(request: SendRequestInput): Promise<SendOutcome> {
    if (request.to === undefined) {
      // The HTTP layer rejects a missing `to` outside TELEGRAM_ONLY mode.
      throw new Error('SendService requires a target group JID ("to")');
    }
    const input: SendInput = { to: request.to, message: request.message };
    if (request.ticketId !== undefined) input.ticketId = request.ticketId;

    const startedAt = this.now();
    const deadline = startedAt + this.sendTimeoutMs;
    const log = input.ticketId ? this.logger.child({ ticketId: input.ticketId }) : this.logger;
    const dedupeKey = input.ticketId ? buildIdempotencyKey(input.ticketId, input.message) : null;

    // Fast path: an identical notification already succeeded within the TTL.
    const duplicate = this.findDuplicate(dedupeKey, log);
    if (duplicate) return duplicate;

    // Fail fast when WhatsApp is not connected: do not queue, do not wait.
    if (this.transport.getStatus() !== 'connected') {
      log.warn({ status: 'failed', error: 'whatsapp_disconnected', reason: 'not_connected' }, 'send rejected before queueing');
      return await this.fail('whatsapp_disconnected', input, log, startedAt);
    }

    // Wait for our turn; the wait counts against this request's budget.
    const release = await this.mutex.acquire(deadline - this.now());
    if (!release) {
      log.warn(
        { status: 'failed', error: 'send_timeout', reason: 'queue_wait', durationMs: this.now() - startedAt },
        'send timed out waiting for the previous send',
      );
      return await this.fail('send_timeout', input, log, startedAt);
    }

    try {
      return await this.sendExclusive(input, dedupeKey, deadline, startedAt, log);
    } finally {
      release();
    }
  }

  private async sendExclusive(
    input: SendInput,
    dedupeKey: string | null,
    deadline: number,
    startedAt: number,
    log: Logger,
  ): Promise<SendOutcome> {
    // The identical request may have completed while we were waiting for the lock.
    const duplicate = this.findDuplicate(dedupeKey, log);
    if (duplicate) return duplicate;

    if (this.transport.getStatus() !== 'connected') {
      log.warn({ status: 'failed', error: 'whatsapp_disconnected', reason: 'disconnected_while_queued' }, 'send aborted after queue');
      return await this.fail('whatsapp_disconnected', input, log, startedAt);
    }

    let lastError: WaSendError | null = null;
    let timedOut = false;
    let sent: { messageId: string } | null = null;

    try {
      // 1. MIN_GAP_MS since the previous actual send attempt finished.
      if (this.lastSendFinishedAt !== null) {
        const gapLeft = this.gapRemaining(this.lastSendFinishedAt);
        if (gapLeft > 0) {
          if (this.now() + gapLeft >= deadline) {
            log.warn({ status: 'failed', error: 'send_timeout', reason: 'min_gap_wait', gapLeftMs: gapLeft }, 'no budget left to respect MIN_GAP_MS');
            return await this.fail('send_timeout', input, log, startedAt);
          }
          await this.sleep(gapLeft);
        }
      }

      // 2. Presence "composing" for a random 1-2 seconds, then send.
      timedOut = await this.composeBeforeSend(input.to, deadline, log);

      // 3. Send with fast retries while the deadline allows it.
      if (!timedOut) {
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
          if (this.transport.getStatus() !== 'connected') {
            lastError = new WaSendError('whatsapp_disconnected', 'WhatsApp is not connected', { retryable: false });
            break;
          }

          const remaining = deadline - this.now();
          if (remaining <= 0) {
            timedOut = true;
            lastError = new WaSendError('send_timeout', 'Send deadline reached before the next attempt', { retryable: true });
            break;
          }

          try {
            sent = await this.transport.sendText(input.to, input.message, { timeoutMs: remaining });
            this.lastSendFinishedAt = this.now();
            break;
          } catch (err) {
            const failure = toWaSendError(err);
            lastError = failure;
            const endedAt = this.now();
            this.lastSendFinishedAt = endedAt;
            log.warn(
              {
                status: 'failed',
                error: failure.code,
                retryable: failure.retryable,
                attempt: attempt + 1,
                ...(failure.serverCode !== undefined ? { serverCode: failure.serverCode } : {}),
              },
              'WhatsApp send attempt failed',
            );

            // Disconnected mid-send: only retry if the socket came back immediately.
            if (failure.code === 'whatsapp_disconnected' && this.transport.getStatus() !== 'connected') break;

            const canRetry = (failure.retryable || failure.code === 'whatsapp_disconnected') && attempt < this.maxRetries;
            if (!canRetry) break;

            const delay = Math.max(this.retryDelayMs(), this.gapRemaining(endedAt));
            const left = deadline - this.now();
            if (left - delay < this.minAttemptBudgetMs) {
              // The retry would not fit in SEND_TIMEOUT_MS: report a timeout, not send_error.
              timedOut = true;
              log.warn(
                {
                  status: 'failed',
                  error: 'send_timeout',
                  reason: 'retry_budget_exhausted',
                  nextRetryDelayMs: delay,
                  remainingMs: Math.max(0, left),
                },
                'stopping retries: SEND_TIMEOUT_MS budget exhausted',
              );
              break;
            }
            await this.sleep(delay);
          }
        }
      }
    } catch (err) {
      // Defensive: an unexpected failure (e.g. the injected sleep rejected) must
      // still produce a clear failed response instead of a 500.
      log.error({ reason: describeError(err) }, 'unexpected error in send pipeline');
      sent = null;
      timedOut = false;
      lastError = new WaSendError('send_error', 'Unexpected error while sending', { retryable: false });
    }

    if (sent) {
      const sentAt = new Date(this.now()).toISOString();
      const body: SendSuccessResponse = {
        status: 'sent',
        channel: 'whatsapp',
        messageId: sent.messageId,
        sentAt,
      };
      if (dedupeKey) this.idempotency.set(dedupeKey, body);
      this.lastSentAt = sentAt;
      log.info(
        { status: 'sent', messageId: sent.messageId, duplicate: false, durationMs: this.now() - startedAt },
        'notification sent',
      );
      return { httpStatus: 200, body };
    }

    let errorCode: SendFailureError;
    if (timedOut) errorCode = 'send_timeout';
    else if (lastError?.code === 'whatsapp_disconnected') errorCode = 'whatsapp_disconnected';
    else if (lastError?.code === 'send_timeout') errorCode = 'send_timeout';
    else errorCode = 'send_error';

    return await this.fail(errorCode, input, log, startedAt);
  }

  /**
   * Sends the "composing" presence, waits a random 1-2 seconds, and returns
   * true if the deadline was reached before a message could be sent.
   * Presence failures are logged and ignored: they must never block a send.
   */
  private async composeBeforeSend(jid: string, deadline: number, log: Logger): Promise<boolean> {
    const budget = Math.max(0, deadline - this.now());
    let timer: NodeJS.Timeout | undefined;
    const presence = this.transport.sendComposing(jid).catch((err: unknown) => {
      log.debug({ reason: describeError(err).message }, 'composing presence failed; sending anyway');
    });
    const guard = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budget);
    });
    try {
      await Promise.race([presence, guard]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const delay = Math.max(0, this.composeDelayMs());
    const left = deadline - this.now();
    if (left <= 0) return true;
    await this.sleep(Math.min(delay, left));
    return this.now() >= deadline;
  }

  private findDuplicate(dedupeKey: string | null, log: Logger): SendOutcome | null {
    if (!dedupeKey) return null;
    const previous = this.idempotency.get(dedupeKey);
    if (!previous) return null;
    log.info({ status: 'sent', messageId: previous.messageId, duplicate: true }, 'duplicate notification skipped');
    return { httpStatus: 200, body: { ...previous, duplicate: true } };
  }

  private async fail(error: SendFailureError, input: SendInput, log: Logger, startedAt: number): Promise<SendOutcome> {
    let fallback: FallbackOutcome;
    try {
      fallback = await this.telegram.sendFallback(input.message);
    } catch (err) {
      log.warn({ reason: describeError(err).message }, 'Telegram fallback threw unexpectedly');
      fallback = 'telegram_failed';
    }
    log.warn({ status: 'failed', error, fallback, durationMs: this.now() - startedAt }, 'notification failed');
    const body: SendFailureResponse = { status: 'failed', error, fallback };
    return { httpStatus: HTTP_STATUS_BY_ERROR[error], body };
  }

  private gapRemaining(since: number): number {
    return Math.max(0, this.minGapMs - (this.now() - since));
  }
}

function toWaSendError(err: unknown): WaSendError {
  if (err instanceof WaSendError) return err;
  const info = describeError(err);
  // Unknown transport errors are treated as transient send_error.
  return new WaSendError('send_error', `${info.name}: ${info.message}`, { retryable: true });
}
