import type { Logger } from 'pino';
import { IDEMPOTENCY_TTL_MS } from './config.js';
import { describeError, WaSendError } from './errors.js';
import { buildIdempotencyKey, IdempotencyStore } from './idempotency.js';
import { Mutex } from './mutex.js';
import { TelegramOnlySender } from './send-telegram.js';
import type {
  FallbackOutcome,
  NotificationSender,
  SendFailureError,
  SendFailureResponse,
  SendMultiFailureResponse,
  SendMultiPartialResponse,
  SendMultiSuccessResponse,
  SendOutcome,
  SendRequestInput,
  SendSuccessResponse,
  SendTargetFailure,
  SendTargetResult,
  SendTargetSuccess,
  TelegramPort,
  TelegramSendSuccessResponse,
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
  telegram_disabled: 503,
};

/** Deterministic error/HTTP choice when every target in a multi-send failed differently. */
const MULTI_ERROR_PRIORITY: readonly SendFailureError[] = [
  'send_timeout',
  'send_error',
  'whatsapp_disconnected',
];

const TELEGRAM_MIRROR_TIMEOUT_MS = 5_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 1000-2000 ms, as required for both composing and retry delays. */
const defaultHumanDelayMs = (): number => 1_000 + Math.floor(Math.random() * 1_001);

import type { TelegramSendResult } from '../src/types.js';

type TargetAttempt =
  | { ok: true; body: SendSuccessResponse }
  | { ok: false; error: SendFailureError };

type RawMultiResult =
  | { to: string; ok: true; body: SendSuccessResponse }
  | { to: string; ok: false; error: SendFailureError };

type MirrorOutcome =
  | { kind: 'disabled' }
  | { kind: 'sent' | 'duplicate'; body: TelegramSendSuccessResponse }
  | { kind: 'failed' };

function normalizeTargets(to: string | string[] | undefined): string[] {
  if (to === undefined) return [];
  const list = Array.isArray(to) ? to : [to];
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const target of list) {
    if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  }
  return targets;
}

/**
 * Synchronous, single-flight notification pipeline:
 *
 *   idempotency check -> mutex -> re-check -> MIN_GAP_MS -> composing 1-2s
 *   -> send (+ retries 1-2s apart, bounded by the deadline) -> ack -> cache
 *   -> Telegram mirror/log once per request (when Telegram is configured)
 *
 * A request holds the mutex for its whole WhatsApp send, so concurrent
 * requests are processed strictly one after another and each gets its own
 * response.
 *
 * `to` may contain several group JIDs: all targets are processed in order
 * inside one request (still serialized by the mutex and MIN_GAP_MS), each
 * with its own idempotency key, and a per-target response is returned.
 *
 * Telegram mirror:
 *   - TELEGRAM_ONLY=true never uses this class (Telegram is primary).
 *   - In WhatsApp mode, when Telegram is configured, every request also
 *     sends the same message to Telegram (honouring `threadId`/`button`),
 *     once per request (not per target), with its own 24h idempotency key.
 *     If WhatsApp succeeds but the Telegram mirror fails, the response stays
 *     200 with `telegram: "failed"`; if WhatsApp fails, Telegram is still
 *     attempted and its outcome is reported in `fallback`.
 */
export class SendService implements NotificationSender {
  private readonly transport: SendTransport;
  private readonly telegram: TelegramPort;
  private readonly idempotency: IdempotencyStore<SendSuccessResponse>;
  private readonly telegramIdempotency: IdempotencyStore<TelegramSendSuccessResponse>;
  private readonly telegramOnlySender: TelegramOnlySender;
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
    this.telegramIdempotency = new IdempotencyStore<TelegramSendSuccessResponse>(
      IDEMPOTENCY_TTL_MS,
      this.now,
    );
    this.telegramOnlySender = new TelegramOnlySender({
      telegram: this.telegram,
      idempotency: this.telegramIdempotency,
      logger: this.logger,
      sendTimeoutMs: this.sendTimeoutMs,
      minGapMs: this.minGapMs,
      maxRetries: this.maxRetries,
      retryDelayMs: this.retryDelayMs,
      sleep: this.sleep,
      now: this.now,
    });
  }

  /** ISO-8601 time of the last successful send in this process, or null. */
  getLastSentAt(): string | null {
    return this.lastSentAt;
  }

  async send(request: SendRequestInput): Promise<SendOutcome> {
    const channel = request.channel ?? 'both';
    if (channel === 'telegram') return await this.sendTelegramChannel(request);

    const targets = normalizeTargets(request.to);
    if (targets.length === 0) {
      // The HTTP layer rejects a missing `to` for channel whatsapp/both.
      throw new Error('SendService requires a target group JID ("to")');
    }
    if (targets.length === 1) return await this.sendSingle(targets[0]!, request);
    return await this.sendMulti(targets, request);
  }

  private shouldMirrorToTelegram(request: SendRequestInput): boolean {
    return (request.channel ?? 'both') !== 'whatsapp' && this.telegram.enabled;
  }

  private async sendTelegramChannel(request: SendRequestInput): Promise<SendOutcome> {
    if (!this.telegram.enabled) {
      this.logger.warn(
        { status: 'failed', error: 'telegram_disabled', fallback: 'disabled' },
        'Telegram channel requested but Telegram credentials are not configured',
      );
      return {
        httpStatus: HTTP_STATUS_BY_ERROR.telegram_disabled,
        body: { status: 'failed', error: 'telegram_disabled', fallback: 'disabled' },
      };
    }

    const outcome = await this.telegramOnlySender.send(request);
    if (outcome.httpStatus === 200 && outcome.body.status === 'sent' && 'sentAt' in outcome.body) {
      this.lastSentAt = outcome.body.sentAt;
    }
    return outcome;
  }

  private buildTargetKey(ticketId: string | undefined, message: string, target: string): string | null {
    if (!ticketId) return null;
    return buildIdempotencyKey(ticketId, message, undefined, undefined, target);
  }

  private buildMirrorKey(request: SendRequestInput): string | null {
    if (!request.ticketId) return null;
    return buildIdempotencyKey(request.ticketId, request.message, request.threadId, request.button);
  }

  private async sendSingle(target: string, request: SendRequestInput): Promise<SendOutcome> {
    const input: SendInput = { to: target, message: request.message };
    if (request.ticketId !== undefined) input.ticketId = request.ticketId;

    const startedAt = this.now();
    const deadline = startedAt + this.sendTimeoutMs;
    const log = input.ticketId ? this.logger.child({ ticketId: input.ticketId }) : this.logger;
    const dedupeKey = this.buildTargetKey(input.ticketId, input.message, input.to);
    const mirrorEnabled = this.shouldMirrorToTelegram(request);
    const mirrorKey = mirrorEnabled ? this.buildMirrorKey(request) : null;
    const cachedWa = dedupeKey ? this.idempotency.get(dedupeKey) : undefined;
    const cachedMirror = mirrorKey ? this.telegramIdempotency.get(mirrorKey) : undefined;

    // Fast path: WhatsApp duplicate and Telegram mirror is disabled or already sent.
    if (cachedWa && (!mirrorEnabled || cachedMirror !== undefined)) {
      const duplicate = this.findDuplicate(dedupeKey, log)!;
      const mirror: MirrorOutcome = mirrorEnabled
        ? { kind: 'duplicate', body: cachedMirror! }
        : { kind: 'disabled' };
      return { httpStatus: 200, body: this.withMirrorStatus(duplicate, mirror) };
    }

    // WhatsApp already succeeded previously, but the Telegram mirror still
    // needs to be sent (e.g. it failed before or was added later).
    if (cachedWa) {
      const duplicate = this.findDuplicate(dedupeKey, log)!;
      const mirror: MirrorOutcome = mirrorEnabled
        ? await this.deliverTelegramMirror(request, log)
        : { kind: 'disabled' };
      return { httpStatus: 200, body: this.withMirrorStatus(duplicate, mirror) };
    }

    // Fail fast when WhatsApp is not connected: do not queue, do not wait.
    if (this.transport.getStatus() !== 'connected') {
      log.warn(
        { status: 'failed', error: 'whatsapp_disconnected', reason: 'not_connected' },
        'send rejected before queueing',
      );
      const mirror: MirrorOutcome = mirrorEnabled
        ? await this.deliverTelegramMirror(request, log)
        : { kind: 'disabled' };
      return await this.failSingle('whatsapp_disconnected', log, startedAt, mirror);
    }

    // Wait for our turn; the wait counts against this request's budget.
    const release = await this.mutex.acquire(deadline - this.now());
    if (!release) {
      log.warn(
        { status: 'failed', error: 'send_timeout', reason: 'queue_wait', durationMs: this.now() - startedAt },
        'send timed out waiting for the previous send',
      );
      const mirror: MirrorOutcome = mirrorEnabled
        ? await this.deliverTelegramMirror(request, log)
        : { kind: 'disabled' };
      return await this.failSingle('send_timeout', log, startedAt, mirror);
    }

    let attempt: TargetAttempt;
    try {
      attempt = await this.sendTargetExclusive(input.to, input.message, dedupeKey, deadline, startedAt, log);
    } finally {
      release();
    }

    const mirror: MirrorOutcome = mirrorEnabled
      ? await this.deliverTelegramMirror(request, log)
      : { kind: 'disabled' };
    if (attempt.ok) return { httpStatus: 200, body: this.withMirrorStatus(attempt.body, mirror) };
    return await this.failSingle(attempt.error, log, startedAt, mirror);
  }

  private async sendMulti(targets: string[], request: SendRequestInput): Promise<SendOutcome> {
    const startedAt = this.now();
    const deadline = startedAt + this.sendTimeoutMs;
    const log = request.ticketId ? this.logger.child({ ticketId: request.ticketId }) : this.logger;
    const keys = targets.map((target) => this.buildTargetKey(request.ticketId, request.message, target));
    const mirrorEnabled = this.shouldMirrorToTelegram(request);
    const mirrorKey = mirrorEnabled ? this.buildMirrorKey(request) : null;
    const cachedMirror = mirrorKey ? this.telegramIdempotency.get(mirrorKey) : undefined;

    // Fast path: every target already succeeded and Telegram mirror is settled.
    const cached = keys.map((key) => (key ? this.idempotency.get(key) : undefined));
    if (cached.every((body) => body !== undefined)) {
      const results: SendTargetSuccess[] = targets.map((to, index) => ({
        to,
        ...this.findDuplicate(keys[index] ?? null, log)!,
      }));
      if (!mirrorEnabled || cachedMirror !== undefined) {
        const mirror: MirrorOutcome = mirrorEnabled
          ? { kind: 'duplicate', body: cachedMirror! }
          : { kind: 'disabled' };
        const body = this.withMirrorStatus(
          { status: 'sent' as const, channel: 'whatsapp' as const, results },
          mirror,
        );
        return { httpStatus: 200, body };
      }
      // Telegram mirror still needs to be sent for this already-delivered batch.
      const mirror = await this.deliverTelegramMirror(request, log);
      const body = this.withMirrorStatus(
        { status: 'sent' as const, channel: 'whatsapp' as const, results },
        mirror,
      );
      return { httpStatus: 200, body };
    }

    // Fail fast when WhatsApp is not connected: no target is queued or attempted.
    if (this.transport.getStatus() !== 'connected') {
      log.warn(
        { status: 'failed', error: 'whatsapp_disconnected', reason: 'not_connected', targetCount: targets.length },
        'multi-target send rejected before queueing',
      );
      const mirror: MirrorOutcome = mirrorEnabled
        ? await this.deliverTelegramMirror(request, log)
        : { kind: 'disabled' };
      return await this.failMultiAll(targets, 'whatsapp_disconnected', log, startedAt, mirror);
    }

    const release = await this.mutex.acquire(deadline - this.now());
    if (!release) {
      log.warn(
        {
          status: 'failed',
          error: 'send_timeout',
          reason: 'queue_wait',
          targetCount: targets.length,
          durationMs: this.now() - startedAt,
        },
        'multi-target send timed out waiting for the previous send',
      );
      const mirror: MirrorOutcome = mirrorEnabled
        ? await this.deliverTelegramMirror(request, log)
        : { kind: 'disabled' };
      return await this.failMultiAll(targets, 'send_timeout', log, startedAt, mirror);
    }

    let rawResults: RawMultiResult[];
    try {
      rawResults = [];
      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index]!;
        const key = keys[index] ?? null;
        if (this.now() >= deadline) {
          // Total request budget is exhausted; do not start another target.
          rawResults.push({ to: target, ok: false, error: 'send_timeout' });
          continue;
        }
        const attempt = await this.sendTargetExclusive(target, request.message, key, deadline, startedAt, log);
        if (attempt.ok) rawResults.push({ to: target, ok: true, body: attempt.body });
        else rawResults.push({ to: target, ok: false, error: attempt.error });
      }
    } finally {
      release();
    }

    // One Telegram mirror/log per request (not for channel="whatsapp").
    const mirror: MirrorOutcome = mirrorEnabled
      ? await this.deliverTelegramMirror(request, log)
      : { kind: 'disabled' };

    const failures = rawResults.filter((result): result is Extract<RawMultiResult, { ok: false }> => !result.ok);
    if (failures.length === 0) {
      const results: SendTargetSuccess[] = rawResults.map((result) => ({
        to: result.to,
        ...(result as Extract<RawMultiResult, { ok: true }>).body,
      }));
      const body: SendMultiSuccessResponse = this.withMirrorStatus(
        { status: 'sent', channel: 'whatsapp', results },
        mirror,
      );
      log.info(
        {
          status: 'sent',
          channel: 'whatsapp',
          targetCount: targets.length,
          sentCount: results.length,
          duplicateCount: results.filter((result) => result.duplicate === true).length,
          ...(this.mirrorStatus(mirror) !== undefined ? { telegram: this.mirrorStatus(mirror) } : {}),
          durationMs: this.now() - startedAt,
        },
        'notification sent to multiple targets',
      );
      return { httpStatus: 200, body };
    }

    const fallback = this.mirrorFallback(mirror);

    if (failures.length === rawResults.length) {
      const results: SendTargetFailure[] = rawResults.map((result) => ({
        to: result.to,
        status: 'failed',
        error: (result as Extract<RawMultiResult, { ok: false }>).error,
        fallback,
      }));
      const error = this.pickMultiError(results.map((result) => result.error));
      const body: SendMultiFailureResponse = {
        status: 'failed',
        channel: 'whatsapp',
        error,
        fallback,
        results,
      };
      log.warn(
        {
          status: 'failed',
          channel: 'whatsapp',
          error,
          targetCount: targets.length,
          failedCount: failures.length,
          fallback,
          durationMs: this.now() - startedAt,
        },
        'notification failed for all targets',
      );
      return { httpStatus: HTTP_STATUS_BY_ERROR[error], body };
    }

    const results: SendTargetResult[] = rawResults.map((result) =>
      result.ok
        ? { to: result.to, ...result.body }
        : { to: result.to, status: 'failed', error: result.error, fallback },
    );
    const body: SendMultiPartialResponse = {
      status: 'partial',
      channel: 'whatsapp',
      results,
      fallback,
    };
    log.warn(
      {
        status: 'partial',
        channel: 'whatsapp',
        targetCount: targets.length,
        sentCount: rawResults.length - failures.length,
        failedCount: failures.length,
        fallback,
        durationMs: this.now() - startedAt,
      },
      'notification partially sent',
    );
    return { httpStatus: 207, body };
  }

  private async sendTargetExclusive(
    target: string,
    message: string,
    dedupeKey: string | null,
    deadline: number,
    startedAt: number,
    log: Logger,
  ): Promise<TargetAttempt> {
    // The identical request may have completed while we were waiting for the lock.
    const duplicate = this.findDuplicate(dedupeKey, log);
    if (duplicate) return { ok: true, body: duplicate };

    if (this.transport.getStatus() !== 'connected') {
      log.warn(
        { status: 'failed', error: 'whatsapp_disconnected', reason: 'disconnected_while_queued' },
        'send aborted after queue',
      );
      return { ok: false, error: 'whatsapp_disconnected' };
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
            log.warn(
              { status: 'failed', error: 'send_timeout', reason: 'min_gap_wait', gapLeftMs: gapLeft },
              'no budget left to respect MIN_GAP_MS',
            );
            return { ok: false, error: 'send_timeout' };
          }
          await this.sleep(gapLeft);
        }
      }

      // 2. Presence "composing" for a random 1-2 seconds, then send.
      timedOut = await this.composeBeforeSend(target, deadline, log);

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
            lastError = new WaSendError('send_timeout', 'Send deadline reached before the next attempt', {
              retryable: true,
            });
            break;
          }

          try {
            sent = await this.transport.sendText(target, message, { timeoutMs: remaining });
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

            const canRetry =
              (failure.retryable || failure.code === 'whatsapp_disconnected') && attempt < this.maxRetries;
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
      return { ok: true, body };
    }

    let errorCode: SendFailureError;
    if (timedOut) errorCode = 'send_timeout';
    else if (lastError?.code === 'whatsapp_disconnected') errorCode = 'whatsapp_disconnected';
    else if (lastError?.code === 'send_timeout') errorCode = 'send_timeout';
    else errorCode = 'send_error';

    return { ok: false, error: errorCode };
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

  private findDuplicate(dedupeKey: string | null, log: Logger): SendSuccessResponse | null {
    if (!dedupeKey) return null;
    const previous = this.idempotency.get(dedupeKey);
    if (!previous) return null;
    log.info({ status: 'sent', messageId: previous.messageId, duplicate: true }, 'duplicate notification skipped');
    return { ...previous, duplicate: true };
  }

  private async deliverTelegramMirror(request: SendRequestInput, log: Logger): Promise<MirrorOutcome> {
    if (!this.telegram.enabled) return { kind: 'disabled' };

    const mirrorKey = this.buildMirrorKey(request);
    if (mirrorKey) {
      const previous = this.telegramIdempotency.get(mirrorKey);
      if (previous) {
        log.info(
          { status: 'sent', channel: 'telegram', messageId: previous.messageId, duplicate: true },
          'duplicate Telegram mirror skipped',
        );
        return { kind: 'duplicate', body: previous };
      }
    }

    let result: TelegramSendResult;
    try {
      result = await this.telegram.sendPrimary(request.message, {
        timeoutMs: TELEGRAM_MIRROR_TIMEOUT_MS,
        ...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
        ...(request.button ? { button: request.button } : {}),
      });
    } catch (err) {
      log.warn({ reason: describeError(err).message }, 'Telegram mirror threw unexpectedly');
      result = { ok: false, retryable: true };
    }

    if (!result.ok) {
      log.warn({ status: 'failed', channel: 'telegram' }, 'Telegram mirror failed');
      return { kind: 'failed' };
    }

    const sentAt = new Date(this.now()).toISOString();
    const body: TelegramSendSuccessResponse = {
      status: 'sent',
      channel: 'telegram',
      messageId: result.messageId ?? `telegram-${this.now()}`,
      sentAt,
    };
    if (mirrorKey) this.telegramIdempotency.set(mirrorKey, body);
    log.info(
      { status: 'sent', channel: 'telegram', messageId: body.messageId, duplicate: false },
      'Telegram mirror sent',
    );
    return { kind: 'sent', body };
  }

  private mirrorStatus(mirror: MirrorOutcome): 'sent' | 'duplicate' | 'failed' | undefined {
    return mirror.kind === 'disabled' ? undefined : mirror.kind;
  }

  private mirrorFallback(mirror: MirrorOutcome): FallbackOutcome {
    if (mirror.kind === 'disabled') return 'disabled';
    if (mirror.kind === 'failed') return 'telegram_failed';
    return 'telegram_sent';
  }

  private withMirrorStatus(body: SendSuccessResponse, mirror: MirrorOutcome): SendSuccessResponse;
  private withMirrorStatus(body: SendMultiSuccessResponse, mirror: MirrorOutcome): SendMultiSuccessResponse;
  private withMirrorStatus(
    body: SendSuccessResponse | SendMultiSuccessResponse,
    mirror: MirrorOutcome,
  ): SendSuccessResponse | SendMultiSuccessResponse {
    const status = this.mirrorStatus(mirror);
    return status === undefined ? body : { ...body, telegram: status };
  }

  private async failSingle(
    error: SendFailureError,
    log: Logger,
    startedAt: number,
    mirror: MirrorOutcome,
  ): Promise<SendOutcome> {
    const fallback = this.mirrorFallback(mirror);
    log.warn({ status: 'failed', error, fallback, durationMs: this.now() - startedAt }, 'notification failed');
    const body: SendFailureResponse = { status: 'failed', error, fallback };
    return { httpStatus: HTTP_STATUS_BY_ERROR[error], body };
  }

  private async failMultiAll(
    targets: string[],
    error: SendFailureError,
    log: Logger,
    startedAt: number,
    mirror: MirrorOutcome,
  ): Promise<SendOutcome> {
    const fallback = this.mirrorFallback(mirror);
    const results = targets.map((to) => ({ to, status: 'failed' as const, error, fallback }));
    const body: SendMultiFailureResponse = {
      status: 'failed',
      channel: 'whatsapp',
      error,
      fallback,
      results,
    };
    log.warn(
      {
        status: 'failed',
        channel: 'whatsapp',
        error,
        targetCount: targets.length,
        fallback,
        durationMs: this.now() - startedAt,
      },
      'multi-target notification failed before sending',
    );
    return { httpStatus: HTTP_STATUS_BY_ERROR[error], body };
  }

  private pickMultiError(errors: SendFailureError[]): SendFailureError {
    for (const candidate of MULTI_ERROR_PRIORITY) {
      if (errors.includes(candidate)) return candidate;
    }
    return errors[0] ?? 'send_error';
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
