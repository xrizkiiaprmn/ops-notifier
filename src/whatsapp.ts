import { Boom } from '@hapi/boom';
import makeWASocket, {
  DisconnectReason,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type BinaryNode,
  type ConnectionState,
  type GroupMetadata,
  type ReconnectContext,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import type { Logger } from 'pino';
import QRCode from 'qrcode';
import { describeError, WaSendError } from './errors.js';
import { createBaileysLogger } from './logger.js';
import type { GroupInfo, QrInfo, WaConnectionStatus, WhatsAppTransport } from './types.js';

/**
 * Disconnect codes after which reconnecting cannot help. 401 needs a new
 * pairing, 440 means another client took over this session.
 */
export const FATAL_DISCONNECT_CODES: ReadonlySet<number> = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.multideviceMismatch,
  DisconnectReason.connectionReplaced,
]);

const MAX_RECONNECT_BACKOFF_MS = 30_000;
const GROUP_FETCH_TIMEOUT_MS = 15_000;

/** Event name Baileys' socket emits for server ACKs of outgoing messages. */
const MESSAGE_ACK_EVENT = 'CB:ack,class:message';

export interface StatusChange {
  previous: WaConnectionStatus;
  current: WaConnectionStatus;
  /** DisconnectReason / Boom status code, when the change was caused by a close. */
  reasonCode?: number;
  detail?: string;
}

/**
 * Reconnect policy for sockets created with `autoConnect: false`.
 *
 * - `restartRequired` (515, normal right after pairing): reconnect immediately.
 * - loggedOut / forbidden / multideviceMismatch / connectionReplaced: stop.
 * - local disconnect initiated by us on a paired session: stop.
 * - everything else: exponential backoff 1s, 2s, 4s ... 30s (+ jitter).
 *   This also applies while the account is not paired yet, so an expired QR
 *   leads to a fresh QR on the next attempt instead of a dead socket.
 */
export function reconnectPolicy(ctx: ReconnectContext): number | false {
  if (ctx.statusCode === DisconnectReason.restartRequired) return 0;
  if (ctx.statusCode !== undefined && FATAL_DISCONNECT_CODES.has(ctx.statusCode)) return false;
  if (ctx.initiatedBy === 'local' && ctx.isLoggedIn) return false;

  const exponent = Math.min(Math.max(ctx.attempt - 1, 0), 5);
  const backoff = Math.min(MAX_RECONNECT_BACKOFF_MS, 1_000 * 2 ** exponent);
  return backoff + Math.floor(Math.random() * 250);
}

export interface WhatsAppServiceOptions {
  authDir: string;
  logger: Logger;
}

/**
 * Owns the single Baileys socket for the lifetime of the process
 * (`autoConnect: false` + built-in reconnect policy, Baileys >= 7.1).
 */
export class WhatsAppService implements WhatsAppTransport {
  private sock: WASocket | null = null;
  private status: WaConnectionStatus = 'connecting';
  private qrInfo: QrInfo | null = null;
  private stopping = false;
  private statusListener: ((change: StatusChange) => void) | null = null;
  /** Rejectors for in-flight ack waits; called when the connection closes. */
  private readonly closeWaiters = new Set<() => void>();

  constructor(private readonly options: WhatsAppServiceOptions) {}

  setStatusListener(listener: (change: StatusChange) => void): void {
    this.statusListener = listener;
  }

  getStatus(): WaConnectionStatus {
    return this.status;
  }

  getQr(): QrInfo | null {
    return this.status === 'needs_qr' ? this.qrInfo : null;
  }

  /** Loads the auth state and starts the socket. Does not wait for "connected". */
  async start(): Promise<void> {
    const logger = this.options.logger;
    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    const baileysLogger = createBaileysLogger(logger);

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      logger: baileysLogger,
      // Baileys >= 7.1 manages reconnects on this same socket. This keeps
      // caches alive and avoids tearing the socket down on every blip.
      autoConnect: false,
      reconnect: reconnectPolicy,
      // Stay "offline" so the paired phone keeps receiving push notifications.
      markOnlineOnConnect: false,
      // Do not request the full chat history on login. Keep the default
      // shouldSyncHistoryMessage: Baileys needs the non-full initial sync for
      // LID mappings (disabling all sync causes session errors).
      syncFullHistory: false,
    });

    this.sock = sock;

    sock.ev.on('creds.update', () => {
      saveCreds().catch((err: unknown) => {
        logger.error({ reason: describeError(err) }, 'failed to persist WhatsApp credentials');
      });
    });

    sock.ev.on('connection.update', (update) => {
      this.handleConnectionUpdate(update);
    });

    logger.info({ authDir: this.options.authDir }, 'starting WhatsApp connection');
    // connect() stays pending until the first successful login, and rejects
    // when the socket closes without a reconnect (e.g. loggedOut). Connection
    // state is reported through connection.update, so only log a rejection.
    sock.connect().catch((err: unknown) => {
      if (!this.stopping) {
        logger.debug({ reason: describeError(err) }, 'WhatsApp connect() ended without a reconnect');
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.rejectPendingAcks();
    const sock = this.sock;
    this.sock = null;
    if (!sock) return;
    try {
      await sock.destroy();
    } catch (err) {
      this.options.logger.warn({ reason: describeError(err) }, 'error while closing WhatsApp socket');
    }
  }

  async sendComposing(jid: string): Promise<void> {
    const sock = this.requireConnected();
    await sock.sendPresenceUpdate('composing', jid);
  }

  async sendText(jid: string, text: string, options: { timeoutMs: number }): Promise<{ messageId: string }> {
    const sock = this.requireConnected();
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
    const waiters: CloseWaiterRegistry = {
      add: (waiter) => this.closeWaiters.add(waiter),
      remove: (waiter) => this.closeWaiters.delete(waiter),
    };
    return await sendTextAndAwaitServerAck(
      sock,
      jid,
      text,
      timeoutMs,
      waiters,
      this.options.logger,
      createSendErrorMapper(this.status),
    );
  }

  async listGroups(): Promise<GroupInfo[]> {
    const sock = this.requireConnected();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('groupFetchAllParticipating timed out')), GROUP_FETCH_TIMEOUT_MS);
    });
    try {
      const all = await Promise.race([sock.groupFetchAllParticipating(), timeout]);
      return Object.values(all as Record<string, GroupMetadata>)
        .map((group) => ({
          jid: group.id,
          name: group.subject ?? '',
          participants: Array.isArray(group.participants) ? group.participants.length : 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.jid.localeCompare(b.jid));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private requireConnected(): WASocket {
    const sock = this.sock;
    if (!sock || this.stopping || this.status !== 'connected' || sock.ws?.isOpen !== true) {
      throw new WaSendError('whatsapp_disconnected', `WhatsApp is not connected (status: ${this.status})`, {
        retryable: false,
      });
    }
    return sock;
  }

  private handleConnectionUpdate(update: Partial<ConnectionState>): void {
    if (this.stopping) return;
    const logger = this.options.logger;

    if (update.qr) {
      const qr = update.qr;
      this.qrInfo = { qr, dataUrl: null, updatedAt: new Date().toISOString() };
      void this.renderQrDataUrl(qr);
      logger.info('new WhatsApp pairing QR available via GET /qr');
      this.setStatus('needs_qr');
    }

    if (update.connection === 'connecting') {
      this.setStatus('connecting');
      return;
    }

    if (update.connection === 'open') {
      logger.info('WhatsApp connected');
      this.setStatus('connected');
      return;
    }

    if (update.connection === 'close') {
      const error = update.lastDisconnect?.error;
      const reasonCode = getErrorStatusCode(error);
      const detail = error instanceof Error ? error.message : undefined;

      this.rejectPendingAcks();

      if (reasonCode !== undefined && FATAL_DISCONNECT_CODES.has(reasonCode)) {
        logger.error(
          { reasonCode, reason: detail },
          'WhatsApp connection ended permanently (logged out / forbidden / replaced); automatic reconnect is disabled',
        );
        this.setStatus('logged_out', { reasonCode, detail });
      } else {
        logger.warn({ reasonCode, reason: detail }, 'WhatsApp connection closed; reconnect with backoff is handled by Baileys');
        this.setStatus('connecting', { reasonCode, detail });
        // Safety net: if Baileys ends up not scheduling a reconnect (policy
        // declined or threw), do not stay in "connecting" forever.
        setImmediate(() => {
          if (this.stopping || this.status !== 'connecting') return;
          const socketStatus = this.sock?.status;
          if (socketStatus === 'closed' || socketStatus === 'destroyed') {
            logger.error({ reasonCode }, 'no reconnect was scheduled after close; marking status as logged_out');
            this.setStatus('logged_out', { reasonCode, detail });
          }
        });
      }
    }
  }

  private setStatus(next: WaConnectionStatus, extra: { reasonCode?: number; detail?: string } = {}): void {
    if (next !== 'needs_qr') this.qrInfo = null;
    const previous = this.status;
    if (next === previous) return;
    this.status = next;

    const change: StatusChange = { previous, current: next };
    if (extra.reasonCode !== undefined) change.reasonCode = extra.reasonCode;
    if (extra.detail !== undefined) change.detail = extra.detail;
    try {
      this.statusListener?.(change);
    } catch (err) {
      this.options.logger.warn({ reason: describeError(err) }, 'status listener threw');
    }
  }

  private async renderQrDataUrl(qr: string): Promise<void> {
    try {
      const dataUrl = await QRCode.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 1, width: 320 });
      if (this.qrInfo?.qr === qr) {
        this.qrInfo = { ...this.qrInfo, dataUrl };
      }
    } catch (err) {
      this.options.logger.warn({ reason: describeError(err) }, 'failed to render QR code as data URL');
    }
  }

  private rejectPendingAcks(): void {
    for (const waiter of [...this.closeWaiters]) {
      try {
        waiter();
      } catch {
        // waiters only settle their own promise
      }
    }
    this.closeWaiters.clear();
  }
}

/** Lets an in-flight ack wait be rejected as soon as the connection closes. */
export interface CloseWaiterRegistry {
  add(waiter: () => void): void;
  remove(waiter: () => void): void;
}

/** Minimal socket surface used by sendTextAndAwaitServerAck (easy to fake in tests). */
export interface AckWaitSocket {
  ws: {
    on(event: string, listener: (node: BinaryNode) => void): unknown;
    off(event: string, listener: (node: BinaryNode) => void): unknown;
  };
  sendMessage(jid: string, content: { text: string }): Promise<WAMessage | undefined>;
}

/**
 * Sends a text stanza and resolves with Baileys' message id only after the
 * WhatsApp server acknowledged it (`<ack class="message">` without `error`).
 *
 * Why not just await sock.sendMessage()? In Baileys 7.2.4 that resolves once
 * the encrypted stanza has been written to the WebSocket, before the server
 * confirms it. The ACK arrives later on the socket as the raw event
 * `CB:ack,class:message` (the same event Baileys uses internally).
 *
 * Outcomes:
 *  - ACK without `error`            -> resolve { messageId }
 *  - ACK with `error` (NACK)        -> send_error, not retryable
 *  - connection closed before ACK   -> whatsapp_disconnected
 *  - no ACK within timeoutMs        -> send_timeout, retryable
 */
export function sendTextAndAwaitServerAck(
  sock: AckWaitSocket,
  jid: string,
  text: string,
  timeoutMs: number,
  closeWaiters: CloseWaiterRegistry,
  logger?: Pick<Logger, 'debug'>,
  mapError: (err: unknown) => WaSendError = (err) => createSendErrorMapper('connected')(err),
): Promise<{ messageId: string }> {
  return new Promise<{ messageId: string }>((resolve, reject) => {
    let settled = false;
    let messageId: string | null = null;
    /** ACKs can beat sendMessage()'s return; keep them until the id is known. */
    const earlyAcks = new Map<string, BinaryNode>();
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      sock.ws.off(MESSAGE_ACK_EVENT, onAck);
      closeWaiters.remove(onConnectionClosed);
    };

    const finish = (error: WaSendError | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve({ messageId: messageId as string });
    };

    const evaluateAck = (ack: BinaryNode): void => {
      if (settled || messageId === null || ack.attrs?.id !== messageId) return;
      if (ack.attrs.error) {
        // Server refused the stanza (NACK). Retrying the same message would
        // usually be refused again and can hurt the account, so do not retry.
        finish(
          new WaSendError('send_error', `WhatsApp server rejected the message (code ${ack.attrs.error})`, {
            retryable: false,
            serverCode: ack.attrs.error,
          }),
        );
        return;
      }
      finish(null);
    };

    const onAck = (ack: BinaryNode): void => {
      const ackId = ack?.attrs?.id;
      if (!ackId) return;
      if (messageId === null) {
        earlyAcks.set(ackId, ack);
        return;
      }
      evaluateAck(ack);
    };

    const onConnectionClosed = (): void => {
      finish(
        new WaSendError('whatsapp_disconnected', 'WhatsApp connection closed before the server acknowledged the message', {
          retryable: false,
        }),
      );
    };

    timer = setTimeout(() => {
      finish(
        new WaSendError('send_timeout', `WhatsApp server did not acknowledge the message within ${timeoutMs} ms`, {
          retryable: true,
        }),
      );
    }, timeoutMs);

    // Register the ACK listener *before* sending so an early ACK is not lost.
    sock.ws.on(MESSAGE_ACK_EVENT, onAck);
    closeWaiters.add(onConnectionClosed);

    Promise.resolve()
      .then(() => sock.sendMessage(jid, { text }))
      .then((sent: WAMessage | undefined) => {
        if (settled) return;
        const id = sent?.key?.id;
        if (!id) {
          finish(new WaSendError('send_error', 'Baileys did not return a message id', { retryable: true }));
          return;
        }
        messageId = id;
        const early = earlyAcks.get(id);
        earlyAcks.clear();
        if (early) {
          evaluateAck(early);
        } else {
          logger?.debug({ messageId: id }, 'message written to socket; waiting for server ack');
        }
      })
      .catch((err: unknown) => {
        if (settled) return;
        finish(mapError(err));
      });
  });
}

/**
 * Maps an error thrown while preparing/sending a message to a WaSendError.
 * `currentStatus` is the transport status at the time of the failure.
 */
export function createSendErrorMapper(currentStatus: WaConnectionStatus): (err: unknown) => WaSendError {
  return (err: unknown): WaSendError => {
    if (err instanceof WaSendError) return err;

    const info = describeError(err);
    const statusCode = getErrorStatusCode(err);
    const message = `${info.name}: ${info.message}`;

    // A closed socket (or one that closed while sending) is reported as a
    // connection problem so the caller gets 503 whatsapp_disconnected.
    if (currentStatus !== 'connected' || statusCode === DisconnectReason.connectionClosed) {
      return new WaSendError('whatsapp_disconnected', message, {
        retryable: false,
        ...(statusCode !== undefined ? { serverCode: String(statusCode) } : {}),
      });
    }

    // Other 4xx codes from Baileys are refusals (bad request, NACKs, restricted
    // account, ...). 408 while still connected is a query timeout -> transient.
    const permanent =
      statusCode !== undefined && statusCode >= 400 && statusCode < 500 && statusCode !== DisconnectReason.timedOut;
    return new WaSendError('send_error', message, {
      retryable: !permanent,
      ...(statusCode !== undefined ? { serverCode: String(statusCode) } : {}),
    });
  };
}

function getErrorStatusCode(err: unknown): number | undefined {
  if (err instanceof Boom) return err.output.statusCode;
  if (typeof err === 'object' && err !== null && 'output' in err) {
    const output = (err as { output?: { statusCode?: unknown } }).output;
    if (typeof output?.statusCode === 'number') return output.statusCode;
  }
  return undefined;
}
