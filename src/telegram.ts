import type { Logger } from 'pino';
import type {
  FallbackOutcome,
  TelegramInlineButton,
  TelegramPort,
  TelegramPrimaryPort,
  TelegramSendResult,
} from './types.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const TELEGRAM_TEXT_LIMIT = 4_096;
const TELEGRAM_TIMEOUT_MS = 5_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function truncateForTelegram(text: string): string {
  if (text.length <= TELEGRAM_TEXT_LIMIT) return text;
  return `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1)}…`;
}

/**
 * Telegram Bot API client: message delivery (fallback or primary in
 * TELEGRAM_ONLY mode) + admin alerts.
 *
 * Security note: the bot token is part of the request URL. This class never
 * logs the URL, the request body or the raw fetch error, so the token and the
 * message text cannot leak into logs through this path.
 */
export class TelegramNotifier implements TelegramPort, TelegramPrimaryPort {
  constructor(
    private readonly botToken: string | null,
    private readonly chatId: string | null,
    private readonly logger: Logger,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  get enabled(): boolean {
    return Boolean(this.botToken && this.chatId);
  }

  async sendFallback(text: string): Promise<FallbackOutcome> {
    if (!this.enabled) return 'disabled';
    const result = await this.sendMessage(text, TELEGRAM_TIMEOUT_MS);
    return result.ok ? 'telegram_sent' : 'telegram_failed';
  }

  /**
   * Primary-channel send used when TELEGRAM_ONLY=true. `timeoutMs` is clamped
   * to the remaining request budget (and never exceeds 5 seconds). `threadId`
   * (Telegram forum topic) is forwarded as `message_thread_id` only when
   * provided; without it the request body is exactly the legacy payload.
   * Never throws.
   */
  async sendPrimary(
    text: string,
    options: { timeoutMs?: number; threadId?: number; button?: TelegramInlineButton } = {},
  ): Promise<TelegramSendResult> {
    if (!this.enabled) return { ok: false, retryable: false };
    const requested = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
    const timeoutMs = Math.max(1, Math.min(Math.floor(requested), TELEGRAM_TIMEOUT_MS));
    return await this.sendMessage(text, timeoutMs, options.threadId, options.button);
  }

  async sendSystemAlert(text: string): Promise<void> {
    if (!this.enabled) return;
    await this.sendMessage(text, TELEGRAM_TIMEOUT_MS);
  }

  private async sendMessage(
    text: string,
    timeoutMs: number,
    threadId?: number,
    button?: TelegramInlineButton,
  ): Promise<TelegramSendResult> {
    if (!this.botToken || !this.chatId) return { ok: false, retryable: false };
    const url = `${TELEGRAM_API_BASE}/bot${this.botToken}/sendMessage`;
    const threadField = threadId !== undefined ? { threadId } : {};
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: truncateForTelegram(text),
          disable_web_page_preview: true,
          // Only present when a topic/thread was requested: plain text, no parse_mode.
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
          ...(button
            ? {
                reply_markup: {
                  inline_keyboard: [[{ text: button.text, url: button.url }]],
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        // 429 (rate limited) and 5xx are worth retrying; other 4xx (bad chat id,
        // bot blocked, ...) are permanent.
        const retryable = response.status === 429 || response.status >= 500;
        let description = '';
        try {
          const payload = (await response.json()) as { description?: unknown };
          if (typeof payload.description === 'string') description = payload.description;
        } catch {
          // ignore unparseable error bodies
        }
        this.logger.warn({ httpStatus: response.status, description, retryable, ...threadField }, 'Telegram sendMessage failed');
        return { ok: false, retryable };
      }

      let messageId: string | undefined;
      try {
        const payload = (await response.json()) as { result?: { message_id?: unknown } };
        const id = payload.result?.message_id;
        if (typeof id === 'number' || typeof id === 'string') messageId = String(id);
      } catch {
        // Response accepted but body unreadable; the message was still sent.
      }
      return messageId !== undefined ? { ok: true, messageId, retryable: false } : { ok: true, retryable: false };
    } catch (err) {
      // Do not log `err` wholesale: undici errors can carry request details.
      // Network errors and our own timeout abort are retryable.
      const name = err instanceof Error ? err.name : 'UnknownError';
      const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
      const causeCode = typeof cause?.code === 'string' ? cause.code : undefined;
      this.logger.warn({ errName: name, causeCode, retryable: true, ...threadField }, 'Telegram request failed');
      return { ok: false, retryable: true };
    }
  }
}
