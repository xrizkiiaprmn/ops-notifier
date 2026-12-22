import { createHash } from 'node:crypto';

interface Entry<T> {
  value: T;
  expiresAt: number;
}

/**
 * In-memory TTL map. Nothing is persisted: after a restart the 24h window
 * starts over, which is acceptable for this service (see README).
 */
export class IdempotencyStore<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 5_000,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    const now = this.now();
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      this.evict(now);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  /** Drops expired entries, then the oldest ones until there is room for one more. */
  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/**
 * Idempotency key for `ticketId + message` (and, when given, the Telegram
 * `threadId`). Only a hash of the message is kept in memory, never the message
 * text itself.
 *
 * Keys are NUL-separated segments so they cannot run into each other:
 *   without threadId: `<ticketId>\0<sha256(message)>`   (unchanged legacy key)
 *   with threadId:    `<ticketId>\0<threadId>\0<sha256(message)>`
 *
 * The same message sent to two different topics therefore produces two
 * different keys (both are delivered), while a replay of the same
 * ticketId + message + threadId hits the cached success.
 */
export function buildIdempotencyKey(
  ticketId: string,
  message: string,
  threadId?: number,
  button?: { text: string; url: string },
  target?: string,
): string {
  const messageHash = createHash('sha256').update(message, 'utf8').digest('hex');
  let key =
    threadId === undefined
      ? `${ticketId}\u0000${messageHash}`
      : `${ticketId}\u0000${threadId}\u0000${messageHash}`;
  if (button) {
    const buttonHash = createHash('sha256')
      .update(JSON.stringify({ text: button.text, url: button.url }), 'utf8')
      .digest('hex');
    key = `${key}\u0000button\u0000${buttonHash}`;
  }
  // WhatsApp target JID: keeps the same ticket/message sent to two different
  // groups distinct. Omitted for Telegram/legacy callers, preserving old keys.
  if (target !== undefined) key = `${key}\u0000target\u0000${target}`;
  return key;
}
