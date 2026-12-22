import type { Logger } from 'pino';
import { describeError } from './errors.js';
import { buildIdempotencyKey, type IdempotencyStore } from './idempotency.js';
import { Mutex } from './mutex.js';
import type {
  NotificationSender,
  SendFailureError,
  SendFailureResponse,
  SendOutcome,
  SendRequestInput,
  TelegramPrimaryPort,
  TelegramSendResult,
  TelegramSendSuccessResponse,
} from './types.js';

export interface TelegramOnlySenderOptions {
  telegram: TelegramPrimaryPort;
  idempotency: IdempotencyStore<TelegramSendSuccessResponse>;
  logger: Logger;
  /** Total budget of one request, from arrival to response (queue + gap + retries + Telegram call). */
  sendTimeoutMs: number;
  /** Minimum quiet time between two actual Telegram send attempts. */
  minGapMs: number;
  /** Maximum number of retries after the first failed attempt. */
  maxRetries: number;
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
  telegram_disabled: 503,
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 1000-2000 ms, same pacing as the WhatsApp path. */
const defaultRetryDelayMs = (): number => 1_000 + Math.floor(Math.random() * 1_001);

/**
 * Sender for TELEGRAM_ONLY=true: WhatsApp is not used at all, Telegram is the
 * primary channel. It keeps the same guarantees as the WhatsApp pipeline:
 *
 *   idempotency (ticketId [+ threadId] + message, 24h) -> FIFO mutex
 *   -> MIN_GAP_MS -> Telegram sendMessage (+ retries bounded by
 *   SEND_TIMEOUT_MS) -> cache
 *
 * `threadId` (optional, positive integer) targets a Telegram forum topic:
 * it is forwarded as `message_thread_id` and becomes part of the idempotency
 * key, so the same text sent to different topics is delivered to each topic
 * while a replay of the same ticketId + message + threadId is a duplicate.
 *
 * Success: 200 { status: "sent", channel: "telegram", messageId, sentAt }
 * Failure: 502/504 { status: "failed", error, fallback: "telegram_failed" }
 */
export class TelegramOnlySender implements NotificationSender {
  private readonly telegram: TelegramPrimaryPort;
  private readonly idempotency: IdempotencyStore<TelegramSendSuccessResponse>;
  private readonly logger: Logger;
  private readonly sendTimeoutMs: number;
  private readonly minGapMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: () => number;
  private readonly minAttemptBudgetMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private readonly mutex = new Mutex();
  /** When the most recent actual Telegram send attempt finished (success or failure). */
  private lastSendFinishedAt: number | null = null;
  private lastSentAt: string | null = null;

  constructor(options: TelegramOnlySenderOptions) {
    this.telegram = options.telegram;
    this.idempotency = options.idempotency;
    this.logger = options.logger;
    this.sendTimeoutMs = options.sendTimeoutMs;
    this.minGapMs = options.minGapMs;
    this.maxRetries = options.maxRetries;
    this.retryDelayMs = options.retryDelayMs ?? defaultRetryDelayMs;
    this.minAttemptBudgetMs = options.minAttemptBudgetMs ?? 500;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  getLastSentAt(): string | null {
    return this.lastSentAt;
  }

  async send(input: SendRequestInput): Promise<SendOutcome> {
    const startedAt = this.now();
    const deadline = startedAt + this.sendTimeoutMs;
    // Log correlation only (never the message text): ticketId and, if present, threadId.
    const logFields: { ticketId?: string; threadId?: number } = {};
    if (input.ticketId) logFields.ticketId = input.ticketId;
    if (input.threadId !== undefined) logFields.threadId = input.threadId;
    const log = Object.keys(logFields).length > 0 ? this.logger.child(logFields) : this.logger;
    // threadId is part of the key: same ticketId + message to different topics are distinct sends.
    const dedupeKey = input.ticketId
      ? buildIdempotencyKey(input.ticketId, input.message, input.threadId, input.button)
      : null;

    // Fast path: an identical notification already succeeded within the TTL.
    const duplicate = this.findDuplicate(dedupeKey, log);
    if (duplicate) return duplicate;

    // Wait for our turn; the wait counts against this request's budget.
    const release = await this.mutex.acquire(deadline - this.now());
    if (!release) {
      log.warn(
        { status: 'failed', error: 'send_timeout', reason: 'queue_wait', durationMs: this.now() - startedAt },
        'Telegram send timed out waiting for the previous send',
      );
      return this.fail('send_timeout', log, startedAt);
    }

    try {
      return await this.sendExclusive(input, dedupeKey, deadline, startedAt, log);
    } finally {
      release();
    }
  }

  private async sendExclusive(
    input: SendRequestInput,
    dedupeKey: string | null,
    deadline: number,
    startedAt: number,
    log: Logger,
  ): Promise<SendOutcome> {
    // The identical request may have completed while we were waiting for the lock.
    const duplicate = this.findDuplicate(dedupeKey, log);
    if (duplicate) return duplicate;

    let timedOut = false;
    let sent: TelegramSendResult | null = null;

    try {
      // 1. MIN_GAP_MS since the previous actual send attempt finished.
      if (this.lastSendFinishedAt !== null) {
        const gapLeft = this.gapRemaining(this.lastSendFinishedAt);
        if (gapLeft > 0) {
          if (this.now() + gapLeft >= deadline) {
            log.warn(
              { status: 'failed', error: 'send_timeout', reason: 'min_gap_wait', gapLeftMs: gapLeft },
              'no budget left to respect MIN_GAP_MS',
            );
            return this.fail('send_timeout', log, startedAt);
          }
          await this.sleep(gapLeft);
        }
      }

      // 2. Telegram send with fast retries while the deadline allows it.
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }

        let result: TelegramSendResult;
        try {
          result = await this.telegram.sendPrimary(input.message, {
            timeoutMs: remaining,
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            ...(input.button ? { button: input.button } : {}),
          });
        } catch (err) {
          // TelegramNotifier never throws, but stay defensive.
          log.error({ reason: describeError(err).message }, 'unexpected error from Telegram sender');
          result = { ok: false, retryable: true };
        }
        const endedAt = this.now();
        this.lastSendFinishedAt = endedAt;

        if (result.ok) {
          sent = result;
          break;
        }

        log.warn(
          { status: 'failed', error: 'send_error', retryable: result.retryable, attempt: attempt + 1 },
          'Telegram send attempt failed',
        );

        if (!result.retryable || attempt >= this.maxRetries) break;

        const delay = Math.max(this.retryDelayMs(), this.gapRemaining(endedAt));
        const left = deadline - this.now();
        if (left - delay < this.minAttemptBudgetMs) {
          // The retry would not fit in SEND_TIMEOUT_MS: report a timeout.
          timedOut = true;
          log.warn(
            {
              status: 'failed',
              error: 'send_timeout',
              reason: 'retry_budget_exhausted',
              nextRetryDelayMs: delay,
              remainingMs: Math.max(0, left),
            },
            'stopping Telegram retries: SEND_TIMEOUT_MS budget exhausted',
          );
          break;
        }
        await this.sleep(delay);
      }
    } catch (err) {
      // Defensive: an unexpected failure (e.g. an injected sleep rejecting)
      // must still produce a clear failed response instead of a 500.
      log.error({ reason: describeError(err) }, 'unexpected error in Telegram-only send pipeline');
      sent = null;
      timedOut = false;
    }

    if (sent) {
      const sentAt = new Date(this.now()).toISOString();
      const messageId = sent.messageId ?? `telegram-${this.now()}`;
      const body: TelegramSendSuccessResponse = {
        status: 'sent',
        channel: 'telegram',
        messageId,
        sentAt,
      };
      if (dedupeKey) this.idempotency.set(dedupeKey, body);
      this.lastSentAt = sentAt;
      log.info(
        { status: 'sent', channel: 'telegram', messageId, duplicate: false, durationMs: this.now() - startedAt },
        'notification sent via Telegram',
      );
      return { httpStatus: 200, body };
    }

    const errorCode: SendFailureError = timedOut ? 'send_timeout' : 'send_error';
    return this.fail(errorCode, log, startedAt);
  }

  private findDuplicate(dedupeKey: string | null, log: Logger): SendOutcome | null {
    if (!dedupeKey) return null;
    const previous = this.idempotency.get(dedupeKey);
    if (!previous) return null;
    log.info({ status: 'sent', channel: 'telegram', messageId: previous.messageId, duplicate: true }, 'duplicate notification skipped');
    return { httpStatus: 200, body: { ...previous, duplicate: true } };
  }

  /**
   * There is no second channel in Telegram-only mode, so a failure reports
   * `fallback: "telegram_failed"` (Telegram was attempted and did not deliver).
   */
  private fail(error: SendFailureError, log: Logger, startedAt: number): SendOutcome {
    const body: SendFailureResponse = { status: 'failed', error, fallback: 'telegram_failed' };
    log.warn(
      { status: 'failed', error, fallback: 'telegram_failed', durationMs: this.now() - startedAt },
      'notification failed (Telegram-only mode)',
    );
    return { httpStatus: HTTP_STATUS_BY_ERROR[error], body };
  }

  private gapRemaining(since: number): number {
    return Math.max(0, this.minGapMs - (this.now() - since));
  }
}
