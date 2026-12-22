/**
 * Shared contracts between the WhatsApp transport, the send orchestrators,
 * the Telegram fallback/primary sender and the HTTP layer.
 */

export type WaConnectionStatus = 'connected' | 'connecting' | 'needs_qr' | 'logged_out';

/**
 * What GET /status reports. All values are WhatsApp connection states, except
 * `telegram_only` which is reported when TELEGRAM_ONLY=true (WhatsApp disabled).
 */
export type ServiceStatus = WaConnectionStatus | 'telegram_only';

export type SendChannel = 'whatsapp' | 'telegram' | 'both';

export type SendFailureError =
  | 'whatsapp_disconnected'
  | 'send_timeout'
  | 'send_error'
  | 'telegram_disabled';

export type FallbackOutcome = 'telegram_sent' | 'telegram_failed' | 'disabled';

/** Response when WhatsApp is the channel that delivered the message. */
export interface SendSuccessResponse {
  status: 'sent';
  channel: 'whatsapp';
  messageId: string;
  /** ISO-8601 timestamp of when the WhatsApp server acknowledged the message. */
  sentAt: string;
  /** Present (and true) only when the response comes from the idempotency cache. */
  duplicate?: true;
  /**
   * Outcome of the Telegram mirror/log in WhatsApp mode when Telegram is
   * configured. Absent when Telegram is not configured; absent on failed
   * responses (see `fallback` there instead).
   */
  telegram?: 'sent' | 'duplicate' | 'failed';
}

/** Response when TELEGRAM_ONLY=true and Telegram delivered the message. */
export interface TelegramSendSuccessResponse {
  status: 'sent';
  channel: 'telegram';
  /** Telegram's message_id for the sent message. */
  messageId: string;
  /** ISO-8601 timestamp of when Telegram accepted the message. */
  sentAt: string;
  /** Present (and true) only when the response comes from the idempotency cache. */
  duplicate?: true;
}

export type SendSuccess = SendSuccessResponse | TelegramSendSuccessResponse;

export interface SendFailureResponse {
  status: 'failed';
  error: SendFailureError;
  fallback: FallbackOutcome;
}

/** Result for one group JID in a multi-target WhatsApp send. */
export interface SendTargetSuccess {
  to: string;
  status: 'sent';
  channel: 'whatsapp';
  messageId: string;
  sentAt: string;
  /** Present (and true) only when this target was answered from the idempotency cache. */
  duplicate?: true;
}

export interface SendTargetFailure {
  to: string;
  status: 'failed';
  error: SendFailureError;
  fallback: FallbackOutcome;
}

export type SendTargetResult = SendTargetSuccess | SendTargetFailure;

/** All targets in a multi-target WhatsApp send succeeded. HTTP 200. */
export interface SendMultiSuccessResponse {
  status: 'sent';
  channel: 'whatsapp';
  results: SendTargetSuccess[];
  /** Outcome of the Telegram mirror/log when Telegram is configured. */
  telegram?: 'sent' | 'duplicate' | 'failed';
}

/** At least one target succeeded and at least one failed. HTTP 207. */
export interface SendMultiPartialResponse {
  status: 'partial';
  channel: 'whatsapp';
  results: SendTargetResult[];
  /** Outcome of the single Telegram fallback performed for the failed target(s). */
  fallback: FallbackOutcome;
}

/** Every target in a multi-target WhatsApp send failed. HTTP 502/503/504. */
export interface SendMultiFailureResponse {
  status: 'failed';
  channel: 'whatsapp';
  error: SendFailureError;
  fallback: FallbackOutcome;
  results: SendTargetFailure[];
}

export type SendResponse =
  | SendSuccess
  | SendFailureResponse
  | SendMultiSuccessResponse
  | SendMultiPartialResponse
  | SendMultiFailureResponse;

export interface SendOutcome {
  httpStatus: number;
  body: SendResponse;
}

export interface TelegramInlineButton {
  text: string;
  url: string;
}

/** Input accepted by the HTTP layer; `to` is optional (DEFAULT_GROUP_JID(S) / telegram-only mode). */
export interface SendRequestInput {
  /** Explicit routing: "whatsapp" | "telegram" | "both". Defaults to "both". */
  channel?: SendChannel;
  /** One group JID, or several group JIDs for a multi-target WhatsApp send. */
  to?: string | string[];
  message: string;
  ticketId?: string;
  /**
   * Telegram forum topic / thread id (positive integer). Used when sending to
   * Telegram (TELEGRAM_ONLY mode, channel:"telegram", or mirror channel:"both");
   * ignored by the WhatsApp sender. Normalized from the HTTP request (integer
   * or digit string) and included in the Telegram idempotency key.
   */
  threadId?: number;
  /**
   * Optional inline URL button for Telegram (one button below the message).
   * Used for every Telegram send (TELEGRAM_ONLY, channel:"telegram", mirror
   * channel:"both"); ignored by the WhatsApp sender.
   */
  button?: TelegramInlineButton;
}

/** Anything the HTTP layer can use to deliver a notification. */
export interface NotificationSender {
  send(input: SendRequestInput): Promise<SendOutcome>;
  /** ISO-8601 time of the last successful send in this process, or null. */
  getLastSentAt(): string | null;
}

export interface QrInfo {
  /** Raw QR payload emitted by Baileys. */
  qr: string;
  /** PNG rendered as a data URL, or null while it is still being rendered. */
  dataUrl: string | null;
  /** ISO-8601 timestamp of when Baileys emitted this QR. */
  updatedAt: string;
}

export interface GroupInfo {
  jid: string;
  name: string;
  participants: number;
}

/**
 * The part of the WhatsApp service the send orchestrator depends on.
 * Keeping it this small lets unit tests swap in a fake transport.
 */
export interface WhatsAppTransport {
  getStatus(): WaConnectionStatus;
  /** Sends a "composing" chat state. Best effort. */
  sendComposing(jid: string): Promise<void>;
  /**
   * Sends a text message and resolves with the message id only after the
   * WhatsApp server acknowledged it. Rejects with WaSendError otherwise.
   * `timeoutMs` bounds the whole operation, including waiting for the ack.
   */
  sendText(jid: string, text: string, options: { timeoutMs: number }): Promise<{ messageId: string }>;
  /** Current QR info, or null when status is not `needs_qr`. */
  getQr(): QrInfo | null;
  /** Lists groups the linked account participates in. */
  listGroups(): Promise<GroupInfo[]>;
}

export interface TelegramPort {
  readonly enabled: boolean;
  /** Sends the notification text as fallback. Never throws. */
  sendFallback(text: string): Promise<FallbackOutcome>;
  /** Sends an operational alert to the admin chat. Never throws. */
  sendSystemAlert(text: string): Promise<void>;
  /**
   * Sends a Telegram message (used as mirror/log in WhatsApp mode). Supports
   * optional topic/thread and inline button. Never throws.
   */
  sendPrimary(
    text: string,
    options?: { timeoutMs?: number; threadId?: number; button?: TelegramInlineButton },
  ): Promise<TelegramSendResult>;
}

/** Result of one Telegram sendMessage call. */
export interface TelegramSendResult {
  ok: boolean;
  /** Telegram message_id when ok. */
  messageId?: string;
  /** Whether another attempt has a reasonable chance to succeed (network, 5xx, 429). */
  retryable: boolean;
}

/** Telegram used as the primary channel (TELEGRAM_ONLY=true). Never throws. */
export interface TelegramPrimaryPort {
  /**
   * `threadId` (positive integer) is forwarded as `message_thread_id` to the
   * Bot API only when provided; when omitted the message goes to the chat's
   * main thread (legacy behaviour).
   * `button` is forwarded as an inline keyboard URL button when provided.
   */
  sendPrimary(
    text: string,
    options?: { timeoutMs?: number; threadId?: number; button?: TelegramInlineButton },
  ): Promise<TelegramSendResult>;
}
