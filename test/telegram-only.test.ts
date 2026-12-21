import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { IdempotencyStore } from '../src/idempotency.js';
import { createSilentLogger } from '../src/logger.js';
import { TelegramOnlySender, type TelegramOnlySenderOptions } from '../src/send-telegram.js';
import type { TelegramSendResult, TelegramSendSuccessResponse } from '../src/types.js';

const MESSAGE = 'Tiket baru #1042: printer lantai 2 macet.';
const START = Date.parse('2026-01-15T08:00:00.000Z');

interface FakeCall {
  index: number;
  text: string;
  timeoutMs: number | undefined;
  /** Present only when the sender forwarded a threadId. */
  threadId: number | undefined;
  startedAt: number;
  endedAt: number;
}

type SendHandler = (call: FakeCall) => Promise<TelegramSendResult>;

/** Telegram mock with virtual time, so retry/timeout tests are deterministic. */
class FakeTelegram {
  readonly calls: FakeCall[] = [];
  handler: SendHandler;

  constructor(private readonly now: () => number) {
    this.handler = async (call) => ({ ok: true, messageId: String(100 + call.index), retryable: false });
  }

  async sendPrimary(text: string, options?: { timeoutMs?: number; threadId?: number }): Promise<TelegramSendResult> {
    const call: FakeCall = {
      index: this.calls.length + 1,
      text,
      timeoutMs: options?.timeoutMs,
      threadId: options?.threadId,
      startedAt: this.now(),
      endedAt: 0,
    };
    this.calls.push(call);
    try {
      return await this.handler(call);
    } finally {
      call.endedAt = this.now();
    }
  }
}

function createHarness(overrides: Partial<TelegramOnlySenderOptions> = {}) {
  let current = START;
  const clock = {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    sleep: async (ms: number) => {
      current += ms;
      await Promise.resolve();
    },
  };
  const telegram = new FakeTelegram(clock.now);
  const idempotency = new IdempotencyStore<TelegramSendSuccessResponse>(24 * 60 * 60 * 1000);
  const sender = new TelegramOnlySender({
    telegram,
    idempotency,
    logger: createSilentLogger(),
    sendTimeoutMs: 1_000,
    minGapMs: 0,
    maxRetries: 2,
    retryDelayMs: () => 10,
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  });
  return { sender, telegram, idempotency, clock };
}

describe('TelegramOnlySender - success path', () => {
  it('sends via Telegram and returns 200 with channel "telegram" and the Telegram message id', async () => {
    const { sender, telegram, clock } = createHarness();

    const outcome = await sender.send({ ticketId: 'T-1', message: MESSAGE });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toEqual({
      status: 'sent',
      channel: 'telegram',
      messageId: '101',
      sentAt: new Date(START).toISOString(),
    });
    expect(outcome.body).not.toHaveProperty('duplicate');
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]).toMatchObject({ text: MESSAGE, timeoutMs: 1_000 });
    expect(sender.getLastSentAt()).toBe(new Date(clock.now()).toISOString());
  });

  it('accepts requests without "to" or ticketId', async () => {
    const { sender, telegram } = createHarness();
    const outcome = await sender.send({ message: 'halo' });
    expect(outcome.httpStatus).toBe(200);
    expect(telegram.calls[0]!.text).toBe('halo');
  });
});

describe('TelegramOnlySender - idempotency', () => {
  it('returns the previous success with duplicate:true for the same ticketId + message', async () => {
    const { sender, telegram } = createHarness();

    const first = await sender.send({ ticketId: 'T-1', message: MESSAGE });
    const second = await sender.send({ ticketId: 'T-1', message: MESSAGE });

    expect(second.httpStatus).toBe(200);
    expect(second.body).toEqual({ ...first.body, duplicate: true });
    expect(telegram.calls).toHaveLength(1);
  });

  it('sends again when message or ticketId differs, and never dedupes without ticketId', async () => {
    const { sender, telegram } = createHarness();

    await sender.send({ ticketId: 'T-1', message: MESSAGE });
    const edited = await sender.send({ ticketId: 'T-1', message: `${MESSAGE} (update)` });
    const otherTicket = await sender.send({ ticketId: 'T-2', message: MESSAGE });
    await sender.send({ message: MESSAGE });
    await sender.send({ message: MESSAGE });

    expect(edited.body).not.toHaveProperty('duplicate');
    expect(otherTicket.body).not.toHaveProperty('duplicate');
    expect(telegram.calls).toHaveLength(5);
  });

  it('does not send twice when identical requests arrive concurrently', async () => {
    const { sender, telegram, clock } = createHarness();
    telegram.handler = async (call) => {
      clock.advance(20);
      return { ok: true, messageId: `TG-${call.index}`, retryable: false };
    };

    const [a, b] = await Promise.all([
      sender.send({ ticketId: 'T-1', message: MESSAGE }),
      sender.send({ ticketId: 'T-1', message: MESSAGE }),
    ]);

    expect(telegram.calls).toHaveLength(1);
    expect([a.httpStatus, b.httpStatus]).toEqual([200, 200]);
    const bodies = [a.body as TelegramSendSuccessResponse, b.body as TelegramSendSuccessResponse];
    expect(bodies.filter((body) => body.duplicate === true)).toHaveLength(1);
    expect(bodies[0]!.messageId).toBe(bodies[1]!.messageId);
  });

  it('does not cache failures, so a retry by the caller is sent again', async () => {
    const { sender, telegram } = createHarness({ maxRetries: 0 });
    let calls = 0;
    telegram.handler = async (call) => {
      calls += 1;
      if (calls === 1) return { ok: false, retryable: false };
      return { ok: true, messageId: `TG-${call.index}`, retryable: false };
    };

    const first = await sender.send({ ticketId: 'T-1', message: MESSAGE });
    const second = await sender.send({ ticketId: 'T-1', message: MESSAGE });

    expect(first.httpStatus).toBe(502);
    expect(first.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(second.httpStatus).toBe(200);
    expect(second.body).not.toHaveProperty('duplicate');
    expect(telegram.calls).toHaveLength(2);
  });
});

describe('TelegramOnlySender - retries and failures', () => {
  it('retries retryable failures with a delay, shrinking the remaining budget, then succeeds', async () => {
    const { sender, telegram, clock } = createHarness({ maxRetries: 2, retryDelayMs: () => 100 });
    let attempts = 0;
    telegram.handler = async (call) => {
      attempts += 1;
      if (attempts <= 2) {
        clock.advance(30);
        return { ok: false, retryable: true };
      }
      return { ok: true, messageId: 'TG-OK', retryable: false };
    };

    const outcome = await sender.send({ ticketId: 'T-1', message: MESSAGE });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({ status: 'sent', channel: 'telegram', messageId: 'TG-OK' });
    expect(telegram.calls).toHaveLength(3);
    expect(telegram.calls[1]!.startedAt - telegram.calls[0]!.endedAt).toBe(100);
    // Each retry receives only the remaining budget: attempt 1 fails at t=30,
    // retry delay 100 -> t=130 -> 870ms left; attempt 2 fails at t=160,
    // retry delay 100 -> t=260 -> 740ms left.
    expect(telegram.calls.map((call) => call.timeoutMs)).toEqual([1_000, 870, 740]);
  });

  it('stops after MAX_RETRIES when Telegram keeps failing', async () => {
    const { sender, telegram } = createHarness({ maxRetries: 2 });
    telegram.handler = async () => ({ ok: false, retryable: true });

    const outcome = await sender.send({ message: MESSAGE });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(telegram.calls).toHaveLength(3);
    expect(sender.getLastSentAt()).toBeNull();
  });

  it('does not retry permanent Telegram errors (bad chat id, bot blocked, ...)', async () => {
    const { sender, telegram } = createHarness({ maxRetries: 2 });
    telegram.handler = async () => ({ ok: false, retryable: false });

    const outcome = await sender.send({ message: MESSAGE });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(telegram.calls).toHaveLength(1);
  });

  it('returns 504 send_timeout when the request abort consumes the whole budget', async () => {
    const { sender, telegram, clock } = createHarness({ maxRetries: 2 });
    telegram.handler = async (call) => {
      clock.advance(call.timeoutMs ?? 0);
      return { ok: false, retryable: true };
    };

    const outcome = await sender.send({ message: MESSAGE });

    expect(outcome.httpStatus).toBe(504);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_timeout', fallback: 'telegram_failed' });
    expect(telegram.calls).toHaveLength(1);
  });

  it('stops retrying once the next retry would not fit in SEND_TIMEOUT_MS', async () => {
    const { sender, telegram, clock } = createHarness({
      sendTimeoutMs: 1_000,
      maxRetries: 5,
      retryDelayMs: () => 400,
      minAttemptBudgetMs: 50,
    });
    telegram.handler = async () => {
      clock.advance(50);
      return { ok: false, retryable: true };
    };

    const outcome = await sender.send({ message: MESSAGE });

    // 3 attempts * 50ms + 2 retry delays * 400ms = 950ms; the 4th would exceed 1000ms.
    expect(telegram.calls).toHaveLength(3);
    expect(clock.now() - START).toBe(950);
    expect(outcome.httpStatus).toBe(504);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_timeout', fallback: 'telegram_failed' });
  });
});

describe('TelegramOnlySender - serialization and MIN_GAP_MS', () => {
  it('processes concurrent requests one by one, in order, with at least MIN_GAP_MS between sends', async () => {
    const { sender, telegram, clock } = createHarness({ minGapMs: 50 });
    telegram.handler = async (call) => {
      clock.advance(10);
      return { ok: true, messageId: `TG-${call.index}`, retryable: false };
    };

    const [a, b, c] = await Promise.all([
      sender.send({ message: 'pesan A' }),
      sender.send({ message: 'pesan B' }),
      sender.send({ message: 'pesan C' }),
    ]);

    expect([a.httpStatus, b.httpStatus, c.httpStatus]).toEqual([200, 200, 200]);
    expect(telegram.calls.map((call) => call.text)).toEqual(['pesan A', 'pesan B', 'pesan C']);
    for (let i = 0; i < telegram.calls.length - 1; i += 1) {
      expect(telegram.calls[i + 1]!.startedAt).toBeGreaterThanOrEqual(telegram.calls[i]!.endedAt + 50);
    }
    // 3 * 10ms send + 2 * 50ms gap = 130ms.
    expect(clock.now() - START).toBe(130);
  });

  it('keeps MIN_GAP_MS between retry attempts when it is larger than the retry delay', async () => {
    const { sender, telegram } = createHarness({
      maxRetries: 1,
      minGapMs: 300,
      retryDelayMs: () => 10,
    });
    let attempts = 0;
    telegram.handler = async (call) => {
      attempts += 1;
      if (attempts === 1) return { ok: false, retryable: true };
      return { ok: true, messageId: `TG-${call.index}`, retryable: false };
    };

    const outcome = await sender.send({ message: MESSAGE });

    expect(outcome.httpStatus).toBe(200);
    expect(telegram.calls[1]!.startedAt - telegram.calls[0]!.endedAt).toBe(300);
  });
});

describe('TelegramOnlySender - threadId (Telegram forum topics)', () => {
  it('forwards threadId to Telegram and keeps the success response shape unchanged', async () => {
    const { sender, telegram } = createHarness();

    const outcome = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 123 });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toEqual({
      status: 'sent',
      channel: 'telegram',
      messageId: '101',
      sentAt: new Date(START).toISOString(),
    });
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]).toMatchObject({ text: MESSAGE, threadId: 123 });
  });

  it('does not forward any threadId when it is omitted (legacy behaviour)', async () => {
    const { sender, telegram } = createHarness();

    await sender.send({ ticketId: 'T-1', message: MESSAGE });

    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]!.threadId).toBeUndefined();
  });

  it('replays ticketId + message + threadId as duplicate without calling Telegram again', async () => {
    const { sender, telegram } = createHarness();

    const first = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 123 });
    const replay = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 123 });

    expect(replay.httpStatus).toBe(200);
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]!.threadId).toBe(123);
  });

  it('treats the same ticketId + message sent to a different threadId as a new send', async () => {
    const { sender, telegram } = createHarness();

    const toTopicA = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 111 });
    const toTopicB = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 222 });

    expect(toTopicA.body).not.toHaveProperty('duplicate');
    expect(toTopicB.body).not.toHaveProperty('duplicate');
    expect(telegram.calls.map((call) => call.threadId)).toEqual([111, 222]);
    expect(telegram.calls[0]!.text).toBe(MESSAGE);
    expect(telegram.calls[1]!.text).toBe(MESSAGE);
  });

  it('keeps threadId and non-threadId sends in separate idempotency buckets', async () => {
    const { sender, telegram } = createHarness();

    // Legacy send first, then the same text to a topic: both must be delivered.
    const legacy = await sender.send({ ticketId: 'T-1', message: MESSAGE });
    const toTopic = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 5 });
    // Replaying each one only returns its own cached success.
    const legacyReplay = await sender.send({ ticketId: 'T-1', message: MESSAGE });
    const topicReplay = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 5 });

    expect(legacy.body).not.toHaveProperty('duplicate');
    expect(toTopic.body).not.toHaveProperty('duplicate');
    expect(legacyReplay.body).toEqual({ ...legacy.body, duplicate: true });
    expect(topicReplay.body).toEqual({ ...toTopic.body, duplicate: true });
    expect(telegram.calls.map((call) => call.threadId)).toEqual([undefined, 5]);
  });

  it('does not cache failures with threadId, so a retry by the caller reaches Telegram again', async () => {
    const { sender, telegram } = createHarness({ maxRetries: 0 });
    let calls = 0;
    telegram.handler = async (call) => {
      calls += 1;
      if (calls === 1) return { ok: false, retryable: false };
      return { ok: true, messageId: `TG-${call.index}`, retryable: false };
    };

    const first = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 123 });
    const second = await sender.send({ ticketId: 'T-1', message: MESSAGE, threadId: 123 });

    expect(first.httpStatus).toBe(502);
    expect(first.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(second.httpStatus).toBe(200);
    expect(second.body).not.toHaveProperty('duplicate');
    expect(telegram.calls.map((call) => call.threadId)).toEqual([123, 123]);
  });

  it('logs threadId + ticketId for correlation but never the message text', async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: 'info', name: 'ops-notifier-test' },
      {
        write(line: string) {
          lines.push(line);
        },
      },
    );
    const secretMessage = 'RAHASIA-ISI-TIKET-9f3a';
    const { sender, telegram } = createHarness({ logger, maxRetries: 0 });

    await sender.send({ ticketId: 'T-77', message: secretMessage, threadId: 777 });
    telegram.handler = async () => ({ ok: false, retryable: false });
    await sender.send({ ticketId: 'T-78', message: secretMessage, threadId: 888 });

    const logs = lines.join('\n');
    expect(logs).toContain('"ticketId":"T-77"');
    expect(logs).toContain('"threadId":777');
    expect(logs).toContain('"ticketId":"T-78"');
    expect(logs).toContain('"threadId":888');
    expect(logs).not.toContain(secretMessage);
  });
});
