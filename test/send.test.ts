import { describe, expect, it } from 'vitest';
import { WaSendError } from '../src/errors.js';
import { IdempotencyStore } from '../src/idempotency.js';
import { createSilentLogger } from '../src/logger.js';
import { SendService, type SendServiceOptions, type SendTransport } from '../src/send.js';
import type {
  FallbackOutcome,
  SendSuccessResponse,
  TelegramPort,
  WaConnectionStatus,
} from '../src/types.js';

const GROUP = '120363012345678901@g.us';
const TICKET_MESSAGE = 'Tiket baru #1042: printer lantai 2 macet.';

interface FakeCall {
  index: number;
  jid: string;
  text: string;
  timeoutMs: number;
  startedAt: number;
  endedAt: number;
}

type SendHandler = (call: FakeCall) => Promise<{ messageId: string }>;

/** WhatsApp mock. Time is virtual so timeout/retry tests are deterministic and instant. */
class FakeTransport implements SendTransport {
  status: WaConnectionStatus = 'connected';
  readonly calls: FakeCall[] = [];
  readonly composingCalls: Array<{ jid: string; at: number }> = [];
  handler: SendHandler;
  composingHandler: (jid: string) => Promise<void> = async () => {};

  constructor(private readonly now: () => number) {
    this.handler = async (call) => ({ messageId: `MSG-${call.index}` });
  }

  getStatus(): WaConnectionStatus {
    return this.status;
  }

  async sendComposing(jid: string): Promise<void> {
    this.composingCalls.push({ jid, at: this.now() });
    await this.composingHandler(jid);
  }

  async sendText(jid: string, text: string, options: { timeoutMs: number }): Promise<{ messageId: string }> {
    const call: FakeCall = {
      index: this.calls.length + 1,
      jid,
      text,
      timeoutMs: options.timeoutMs,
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

class FakeTelegram implements TelegramPort {
  readonly fallbackTexts: string[] = [];
  readonly alerts: string[] = [];
  readonly primaryCalls: Array<{
    text: string;
    timeoutMs?: number;
    threadId?: number;
    button?: { text: string; url: string };
  }> = [];
  outcome: FallbackOutcome;

  constructor(
    readonly enabled = false,
    outcome?: FallbackOutcome,
  ) {
    this.outcome = outcome ?? (enabled ? 'telegram_sent' : 'disabled');
  }

  async sendFallback(text: string): Promise<FallbackOutcome> {
    this.fallbackTexts.push(text);
    return this.enabled ? this.outcome : 'disabled';
  }

  async sendPrimary(
    text: string,
    options: { timeoutMs?: number; threadId?: number; button?: { text: string; url: string } } = {},
  ): Promise<{ ok: boolean; messageId?: string; retryable: boolean }> {
    this.fallbackTexts.push(text);
    this.primaryCalls.push({ text, ...options });
    if (!this.enabled) return { ok: false, retryable: false };
    if (this.outcome === 'telegram_failed') return { ok: false, retryable: true };
    return { ok: true, messageId: `TG-${this.primaryCalls.length}`, retryable: false };
  }

  async sendSystemAlert(text: string): Promise<void> {
    this.alerts.push(text);
  }
}

function createHarness(overrides: Partial<SendServiceOptions> & { telegramEnabled?: boolean } = {}) {
  const { telegramEnabled = false, ...serviceOverrides } = overrides;
  let current = Date.parse('2026-01-15T08:00:00.000Z');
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

  const transport = new FakeTransport(clock.now);
  const telegram = new FakeTelegram(telegramEnabled);
  const idempotency = new IdempotencyStore<SendSuccessResponse>(24 * 60 * 60 * 1000);
  const service = new SendService({
    transport,
    telegram,
    idempotency,
    logger: createSilentLogger(),
    sendTimeoutMs: 1_000,
    minGapMs: 0,
    maxRetries: 2,
    composeDelayMs: () => 5,
    retryDelayMs: () => 10,
    now: clock.now,
    sleep: clock.sleep,
    ...serviceOverrides,
  });

  return { service, transport, telegram, idempotency, clock };
}

/** Simulates Baileys running out of time while waiting for the server ACK. */
function hangUntilTimeout(clock: { advance: (ms: number) => void }): SendHandler {
  return (call) => {
    clock.advance(call.timeoutMs);
    return Promise.reject(
      new WaSendError('send_timeout', 'WhatsApp server did not acknowledge the message', { retryable: true }),
    );
  };
}

describe('SendService - success path', () => {
  it('sends composing first, waits, sends once and returns the ack details', async () => {
    const { service, transport, telegram, clock } = createHarness({
      sendTimeoutMs: 5_000,
      composeDelayMs: () => 1_500,
    });

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({ status: 'sent', channel: 'whatsapp', messageId: 'MSG-1' });
    expect(outcome.body).not.toHaveProperty('duplicate');

    const body = outcome.body as SendSuccessResponse;
    expect(body.sentAt).toBe(new Date(clock.now()).toISOString());

    expect(transport.composingCalls).toEqual([{ jid: GROUP, at: Date.parse('2026-01-15T08:00:00.000Z') }]);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]).toMatchObject({ jid: GROUP, text: TICKET_MESSAGE });
    // Composing was followed by the configured 1.5s delay before sending.
    expect(transport.calls[0]!.startedAt - transport.composingCalls[0]!.at).toBe(1_500);
    expect(service.getLastSentAt()).toBe(body.sentAt);
    expect(telegram.fallbackTexts).toHaveLength(0);
  });

  it('still sends when the composing presence call fails', async () => {
    const { service, transport } = createHarness();
    transport.composingHandler = async () => {
      throw new Error('presence unavailable');
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(200);
    expect(transport.calls).toHaveLength(1);
  });

  it('passes only the remaining budget to the transport', async () => {
    const { service, transport } = createHarness({ sendTimeoutMs: 1_000, composeDelayMs: () => 200 });
    await service.send({ to: GROUP, message: TICKET_MESSAGE });
    expect(transport.calls[0]!.timeoutMs).toBe(800);
  });
});

describe('SendService - idempotency', () => {
  it('returns the previous success with duplicate:true for the same ticketId + message', async () => {
    const { service, transport } = createHarness();

    const first = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const second = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(second.httpStatus).toBe(200);
    expect(second.body).toEqual({ ...first.body, duplicate: true });
    expect(transport.calls).toHaveLength(1);
    expect(transport.composingCalls).toHaveLength(1);
  });

  it('sends again when the message or the ticketId differs, and never dedupes without a ticketId', async () => {
    const { service, transport } = createHarness();

    await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const edited = await service.send({ to: GROUP, message: `${TICKET_MESSAGE} (update)`, ticketId: 'T-1' });
    const otherTicket = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-2' });
    await service.send({ to: GROUP, message: TICKET_MESSAGE });
    await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(edited.body).not.toHaveProperty('duplicate');
    expect(otherTicket.body).not.toHaveProperty('duplicate');
    expect(transport.calls).toHaveLength(5);
  });

  it('does not send twice when identical requests arrive concurrently', async () => {
    const { service, transport, clock } = createHarness();
    transport.handler = async (call) => {
      clock.advance(20);
      return { messageId: `MSG-${call.index}` };
    };

    const [a, b] = await Promise.all([
      service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' }),
      service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' }),
    ]);

    expect(transport.calls).toHaveLength(1);
    expect(a.httpStatus).toBe(200);
    expect(b.httpStatus).toBe(200);
    const bodies = [a.body as SendSuccessResponse, b.body as SendSuccessResponse];
    expect(bodies.filter((body) => body.duplicate === true)).toHaveLength(1);
    expect(bodies[0]!.messageId).toBe(bodies[1]!.messageId);
  });

  it('does not cache failures, so a retry by the caller is sent again', async () => {
    const { service, transport } = createHarness({ maxRetries: 0 });
    let calls = 0;
    transport.handler = async (call) => {
      calls += 1;
      if (calls === 1) throw new WaSendError('send_error', 'temporary failure', { retryable: true });
      return { messageId: `MSG-${call.index}` };
    };

    const first = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const second = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(first.httpStatus).toBe(502);
    expect(first.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'disabled' });
    expect(second.httpStatus).toBe(200);
    expect(second.body).not.toHaveProperty('duplicate');
    expect(transport.calls).toHaveLength(2);
  });
});

describe('SendService - retries', () => {
  it('retries retryable failures with a 1-2s style delay and succeeds on a later attempt', async () => {
    const { service, transport, telegram, clock } = createHarness({
      sendTimeoutMs: 10_000,
      maxRetries: 2,
      retryDelayMs: () => 1_000,
    });
    let attempts = 0;
    transport.handler = async (call) => {
      attempts += 1;
      if (attempts <= 2) {
        clock.advance(30); // simulated time spent on the failed attempt
        throw new WaSendError('send_error', 'WS write failed', { retryable: true });
      }
      return { messageId: 'MSG-OK' };
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({ status: 'sent', messageId: 'MSG-OK' });
    expect(transport.calls).toHaveLength(3);
    // 1s delay between attempts (on top of the 30ms spent failing).
    expect(transport.calls[1]!.startedAt - transport.calls[0]!.endedAt).toBe(1_000);
    expect(transport.calls[2]!.startedAt - transport.calls[1]!.endedAt).toBe(1_000);
    expect(transport.composingCalls).toHaveLength(1);
    expect(telegram.fallbackTexts).toHaveLength(0);
  });

  it('stops after MAX_RETRIES and reports send_error with the Telegram fallback outcome', async () => {
    const { service, transport, telegram } = createHarness({ maxRetries: 2, telegramEnabled: true });
    transport.handler = async () => {
      throw new WaSendError('send_error', 'WS write failed', { retryable: true });
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_sent' });
    expect(transport.calls).toHaveLength(3); // 1 initial attempt + 2 retries
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
    expect(service.getLastSentAt()).toBeNull();
  });

  it('does not retry permanent server rejections (NACK)', async () => {
    const { service, transport, telegram } = createHarness({ maxRetries: 2, telegramEnabled: true });
    telegram.outcome = 'telegram_failed';
    transport.handler = async () => {
      throw new WaSendError('send_error', 'WhatsApp server rejected the message (code 463)', {
        retryable: false,
        serverCode: '463',
      });
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });
});

describe('SendService - timeout', () => {
  it('returns 504 send_timeout when the server ACK never arrives, and tries Telegram', async () => {
    const { service, transport, telegram, clock } = createHarness({ telegramEnabled: true });
    transport.handler = hangUntilTimeout(clock);

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(504);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_timeout', fallback: 'telegram_sent' });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]!.timeoutMs).toBe(995);
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });

  it('stops retrying once the next retry would not fit in SEND_TIMEOUT_MS', async () => {
    const { service, transport, telegram, clock } = createHarness({
      sendTimeoutMs: 1_000,
      maxRetries: 5,
      retryDelayMs: () => 400,
      minAttemptBudgetMs: 50,
      telegramEnabled: true,
    });
    transport.handler = async () => {
      clock.advance(50);
      throw new WaSendError('send_error', 'WS write failed', { retryable: true });
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    // Compose 5ms, then per attempt 50ms + 400ms retry delay:
    // attempt 3 starts at 905ms and fails at 955ms. Only 45ms would remain,
    // not enough for another 400ms delay + attempt, so it stops at 3 attempts.
    expect(transport.calls).toHaveLength(3);
    expect(clock.now() - Date.parse('2026-01-15T08:00:00.000Z')).toBeLessThanOrEqual(1_000);
    expect(outcome.httpStatus).toBe(504);
    expect(outcome.body).toEqual({ status: 'failed', error: 'send_timeout', fallback: 'telegram_sent' });
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });

  it('fails with send_timeout without sending when the queue wait uses up the budget', async () => {
    const { service, transport, telegram, clock } = createHarness({
      sendTimeoutMs: 60,
      composeDelayMs: () => 1,
      telegramEnabled: true,
    });

    let releaseFirst: (() => void) | undefined;
    transport.handler = (call) => {
      if (call.index === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => {
            clock.advance(50);
            resolve({ messageId: 'MSG-1' });
          };
        });
      }
      return Promise.resolve({ messageId: `MSG-${call.index}` });
    };

    // Starts first and holds the lock while "waiting for the ack".
    const firstPromise = service.send({ to: GROUP, message: 'first' });
    await Promise.resolve(); // let the first request enter the critical section
    await Promise.resolve();

    // Second request queues behind the first one. Its real-time mutex timeout is 60ms
    // (virtual time only advances when the fake transport says so).
    const second = await service.send({ to: GROUP, message: 'second' });
    expect(second.httpStatus).toBe(504);
    expect(second.body).toEqual({ status: 'failed', error: 'send_timeout', fallback: 'telegram_sent' });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.fallbackTexts).toEqual(['second']);

    releaseFirst?.();
    const first = await firstPromise;
    expect(first.httpStatus).toBe(200);
  });
});

describe('SendService - disconnected', () => {
  it('fails fast with 503 whatsapp_disconnected without queueing or composing', async () => {
    const { service, transport, telegram, clock } = createHarness({ telegramEnabled: true });
    transport.status = 'connecting';

    const before = clock.now();
    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.body).toEqual({ status: 'failed', error: 'whatsapp_disconnected', fallback: 'telegram_sent' });
    expect(transport.calls).toHaveLength(0);
    expect(transport.composingCalls).toHaveLength(0);
    expect(clock.now()).toBe(before); // no waiting at all
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });

  it('reports fallback "disabled" when Telegram is not configured', async () => {
    const { service, transport } = createHarness();
    transport.status = 'logged_out';

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.body).toEqual({ status: 'failed', error: 'whatsapp_disconnected', fallback: 'disabled' });
  });

  it('returns 503 when the connection drops mid-send instead of retrying blindly', async () => {
    const { service, transport } = createHarness({ telegramEnabled: true });
    transport.handler = async () => {
      transport.status = 'connecting'; // connection closed while waiting for the ACK
      throw new WaSendError('whatsapp_disconnected', 'connection closed before ack', { retryable: false });
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.body).toEqual({ status: 'failed', error: 'whatsapp_disconnected', fallback: 'telegram_sent' });
    expect(transport.calls).toHaveLength(1);
  });
});

describe('SendService - serialization and MIN_GAP_MS', () => {
  it('processes concurrent requests one by one, in order, with at least MIN_GAP_MS between sends', async () => {
    const { service, transport, clock } = createHarness({
      minGapMs: 50,
      composeDelayMs: () => 5,
      retryDelayMs: () => 1,
    });
    transport.handler = async (call) => {
      clock.advance(10);
      return { messageId: `MSG-${call.index}` };
    };

    const [a, b, c] = await Promise.all([
      service.send({ to: GROUP, message: 'pesan A' }),
      service.send({ to: GROUP, message: 'pesan B' }),
      service.send({ to: GROUP, message: 'pesan C' }),
    ]);

    expect([a.httpStatus, b.httpStatus, c.httpStatus]).toEqual([200, 200, 200]);
    expect(transport.calls.map((call) => call.text)).toEqual(['pesan A', 'pesan B', 'pesan C']);

    // Send starts never overlap and never touch.
    for (let i = 0; i < transport.calls.length - 1; i += 1) {
      const previous = transport.calls[i]!;
      const next = transport.calls[i + 1]!;
      expect(next.startedAt).toBeGreaterThanOrEqual(previous.endedAt + 50);
    }

    // 3 sends: 3 * (compose 5 + send 10) + 2 * gap 50 = 145ms total.
    expect(clock.now() - Date.parse('2026-01-15T08:00:00.000Z')).toBe(145);
  });

  it('applies MIN_GAP_MS between two sequential requests as well', async () => {
    const { service, transport, clock } = createHarness({ minGapMs: 80, composeDelayMs: () => 5 });
    transport.handler = async (call) => {
      clock.advance(10);
      return { messageId: `MSG-${call.index}` };
    };

    await service.send({ to: GROUP, message: 'pertama' });
    await service.send({ to: GROUP, message: 'kedua' });

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1]!.startedAt - transport.calls[0]!.endedAt).toBe(85); // 80 gap + 5 composing
  });

  it('keeps MIN_GAP_MS between retry attempts when it is larger than the retry delay', async () => {
    const { service, transport, clock } = createHarness({
      maxRetries: 1,
      minGapMs: 300,
      retryDelayMs: () => 10,
      composeDelayMs: () => 5,
    });
    let attempts = 0;
    transport.handler = async (call) => {
      attempts += 1;
      if (attempts === 1) throw new WaSendError('send_error', 'temporary', { retryable: true });
      return { messageId: `MSG-${call.index}` };
    };

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(200);
    expect(transport.calls[1]!.startedAt - transport.calls[0]!.endedAt).toBe(300);
    expect(clock.now()).toBeGreaterThan(0);
  });
});

describe('SendService - multiple targets', () => {
  const GROUP_B = '120363099999999999@g.us';

  it('sends to every target in order with composing and MIN_GAP_MS between them', async () => {
    const { service, transport, clock } = createHarness({
      minGapMs: 20,
      composeDelayMs: () => 5,
    });
    transport.handler = async (call) => {
      clock.advance(10);
      return { messageId: `MSG-${call.index}` };
    };

    const outcome = await service.send({
      to: [GROUP, GROUP_B],
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toEqual({
      status: 'sent',
      channel: 'whatsapp',
      results: [
        {
          to: GROUP,
          status: 'sent',
          channel: 'whatsapp',
          messageId: 'MSG-1',
          sentAt: new Date(Date.parse('2026-01-15T08:00:00.000Z') + 15).toISOString(),
        },
        {
          to: GROUP_B,
          status: 'sent',
          channel: 'whatsapp',
          messageId: 'MSG-2',
          sentAt: new Date(Date.parse('2026-01-15T08:00:00.000Z') + 50).toISOString(),
        },
      ],
    });
    expect(transport.calls.map((call) => call.jid)).toEqual([GROUP, GROUP_B]);
    expect(transport.composingCalls.map((call) => call.jid)).toEqual([GROUP, GROUP_B]);
    // Target B waits the 20ms gap after A finishes, then its own 5ms composing.
    expect(transport.calls[1]!.startedAt - transport.calls[0]!.endedAt).toBe(25);
  });

  it('keeps ticketId + message idempotency per target JID (separate single sends both deliver)', async () => {
    const { service, transport } = createHarness();

    const first = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const second = await service.send({ to: GROUP_B, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const replay = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(first.httpStatus).toBe(200);
    expect(second.httpStatus).toBe(200);
    expect(first.body).not.toHaveProperty('duplicate');
    expect(second.body).not.toHaveProperty('duplicate');
    expect(replay.body).toEqual({ ...first.body, duplicate: true });
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls.map((call) => call.jid)).toEqual([GROUP, GROUP_B]);
  });

  it('replays a multi-target request as duplicate per cached target without sending again', async () => {
    const { service, transport } = createHarness();

    const first = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE, ticketId: 'T-1' });
    const replay = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(first.httpStatus).toBe(200);
    expect(replay.httpStatus).toBe(200);
    expect(replay.body).toEqual({
      status: 'sent',
      channel: 'whatsapp',
      results: (first.body as { results: unknown[] }).results.map((result) => ({
        ...(result as Record<string, unknown>),
        duplicate: true,
      })),
    });
    expect(transport.calls).toHaveLength(2);
  });

  it('returns 207 partial with one Telegram fallback and caches the targets that succeeded', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    let failB = true;
    transport.handler = async (call) => {
      if (call.jid === GROUP_B && failB) {
        throw new WaSendError('send_error', 'permanent reject on B', { retryable: false });
      }
      return { messageId: `MSG-${call.index}` };
    };

    const partial = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(partial.httpStatus).toBe(207);
    expect(partial.body).toEqual({
      status: 'partial',
      channel: 'whatsapp',
      fallback: 'telegram_sent',
      results: [
        expect.objectContaining({ to: GROUP, status: 'sent', messageId: 'MSG-1', channel: 'whatsapp' }),
        { to: GROUP_B, status: 'failed', error: 'send_error', fallback: 'telegram_sent' },
      ],
    });
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]); // once per request, not per target
    expect(transport.calls.map((call) => call.jid)).toEqual([GROUP, GROUP_B]);

    failB = false;
    const retry = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(retry.httpStatus).toBe(200);
    const retryResults = (retry.body as unknown as { results: Array<Record<string, unknown>> }).results;
    expect(retryResults[0]).toMatchObject({ to: GROUP, duplicate: true, messageId: 'MSG-1' });
    expect(retryResults[1]).toMatchObject({ to: GROUP_B, status: 'sent', messageId: 'MSG-3' });
    expect(retryResults[1]).not.toHaveProperty('duplicate');
    expect(transport.calls).toHaveLength(3);
    expect(telegram.fallbackTexts).toHaveLength(1);
  });

  it('returns 502 failed with per-target results and a single fallback when every target fails', async () => {
    const { service, transport, telegram } = createHarness();
    transport.handler = async () => {
      throw new WaSendError('send_error', 'permanent reject', { retryable: false });
    };

    const outcome = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({
      status: 'failed',
      channel: 'whatsapp',
      error: 'send_error',
      fallback: 'disabled',
      results: [
        { to: GROUP, status: 'failed', error: 'send_error', fallback: 'disabled' },
        { to: GROUP_B, status: 'failed', error: 'send_error', fallback: 'disabled' },
      ],
    });
    expect(transport.calls).toHaveLength(2);
    expect(telegram.enabled).toBe(false);
    expect(telegram.fallbackTexts).toEqual([]);
  });

  it('gives remaining targets send_timeout without sending when the shared budget runs out', async () => {
    const { service, transport, telegram } = createHarness({
      sendTimeoutMs: 40,
      composeDelayMs: () => 20,
      telegramEnabled: true,
    });

    const outcome = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(207);
    expect(outcome.body).toMatchObject({
      status: 'partial',
      fallback: 'telegram_sent',
      results: [
        expect.objectContaining({ to: GROUP, status: 'sent' }),
        { to: GROUP_B, status: 'failed', error: 'send_timeout', fallback: 'telegram_sent' },
      ],
    });
    expect(transport.calls.map((call) => call.jid)).toEqual([GROUP]);
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });

  it('fails all targets fast with 503 when disconnected and falls back once', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    transport.status = 'connecting';

    const outcome = await service.send({ to: [GROUP, GROUP_B], message: TICKET_MESSAGE });

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.body).toEqual({
      status: 'failed',
      channel: 'whatsapp',
      error: 'whatsapp_disconnected',
      fallback: 'telegram_sent',
      results: [
        { to: GROUP, status: 'failed', error: 'whatsapp_disconnected', fallback: 'telegram_sent' },
        { to: GROUP_B, status: 'failed', error: 'whatsapp_disconnected', fallback: 'telegram_sent' },
      ],
    });
    expect(transport.calls).toHaveLength(0);
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });
});

describe('SendService - Telegram mirror in WhatsApp mode', () => {
  it('also sends a successful WhatsApp notification to Telegram once and reports telegram:"sent"', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });

    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({
      status: 'sent',
      channel: 'whatsapp',
      messageId: 'MSG-1',
      telegram: 'sent',
    });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(1);
    expect(telegram.primaryCalls[0]).toMatchObject({
      text: TICKET_MESSAGE,
      timeoutMs: 5_000,
    });
    expect(telegram.fallbackTexts).toEqual([TICKET_MESSAGE]);
  });

  it('does not send the Telegram mirror again on an idempotent replay', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });

    const first = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    const replay = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(first.body).toMatchObject({ status: 'sent', telegram: 'sent' });
    expect(replay.body).toMatchObject({ status: 'sent', duplicate: true, telegram: 'duplicate' });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(1);
  });

  it('mirrors a multi-target send to Telegram exactly once (not per target)', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    const groupB = '120363099999999999@g.us';

    const outcome = await service.send({
      to: [GROUP, groupB],
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({
      status: 'sent',
      channel: 'whatsapp',
      telegram: 'sent',
      results: [
        expect.objectContaining({ to: GROUP, status: 'sent' }),
        expect.objectContaining({ to: groupB, status: 'sent' }),
      ],
    });
    expect(transport.calls).toHaveLength(2);
    expect(telegram.primaryCalls).toHaveLength(1);
    expect(telegram.primaryCalls[0]!.text).toBe(TICKET_MESSAGE);
  });

  it('keeps WhatsApp success (200) when the Telegram mirror fails, and retries the mirror on replay', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    telegram.outcome = 'telegram_failed';

    const first = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(first.httpStatus).toBe(200);
    expect(first.body).toMatchObject({ status: 'sent', channel: 'whatsapp', telegram: 'failed' });
    expect(first.body).not.toHaveProperty('fallback');
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(1);

    telegram.outcome = 'telegram_sent';
    const retry = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });

    expect(retry.httpStatus).toBe(200);
    expect(retry.body).toMatchObject({ status: 'sent', duplicate: true, telegram: 'sent' });
    expect(transport.calls).toHaveLength(1); // WhatsApp not resent
    expect(telegram.primaryCalls).toHaveLength(2); // Telegram mirror retried
  });

  it('forwards threadId/button to the Telegram mirror and dedupes it per topic/button', async () => {
    const { service, telegram } = createHarness({ telegramEnabled: true });
    const button = { text: 'Lihat Tiket', url: 'https://ops.example.com/t/1' };

    const first = await service.send({
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });
    expect(first.body).toMatchObject({ status: 'sent', telegram: 'sent' });
    expect(first.body).not.toHaveProperty('duplicate');

    const same = await service.send({
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });
    expect(same.body).toMatchObject({ duplicate: true, telegram: 'duplicate' });

    const otherTopic = await service.send({
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 456,
      button,
    });
    expect(otherTopic.body).toMatchObject({ duplicate: true, telegram: 'sent' });

    expect(telegram.primaryCalls).toHaveLength(2);
    expect(telegram.primaryCalls[0]).toMatchObject({ threadId: 123, button });
    expect(telegram.primaryCalls[1]).toMatchObject({ threadId: 456, button });
  });

  it('omits the telegram field when Telegram is not configured', async () => {
    const { service } = createHarness(); // telegramEnabled defaults to false
    const outcome = await service.send({ to: GROUP, message: TICKET_MESSAGE, ticketId: 'T-1' });
    expect(outcome.body).not.toHaveProperty('telegram');
  });
});

describe('SendService - channel routing', () => {
  const GROUP_B = '120363099999999999@g.us';

  it('treats explicit channel="both" exactly like the default behavior', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });

    const outcome = await service.send({
      channel: 'both',
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toMatchObject({
      status: 'sent',
      channel: 'whatsapp',
      messageId: 'MSG-1',
      telegram: 'sent',
    });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(1);
  });

  it('channel="whatsapp" sends only to WhatsApp and never touches Telegram (success + duplicate)', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    const button = { text: 'Lihat Tiket', url: 'https://ops.example.com/tickets/T-1' };

    const first = await service.send({
      channel: 'whatsapp',
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });

    expect(first.httpStatus).toBe(200);
    expect(first.body).toMatchObject({
      status: 'sent',
      channel: 'whatsapp',
      messageId: 'MSG-1',
    });
    expect(first.body).not.toHaveProperty('telegram');
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(0);
    expect(telegram.fallbackTexts).toHaveLength(0);

    // Same ticket/message/target with different threadId/button is still the
    // same WhatsApp idempotency key (WhatsApp ignores those Telegram fields).
    const replay = await service.send({
      channel: 'whatsapp',
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 456,
      button: { text: 'Buka', url: 'https://ops.example.com/other' },
    });
    expect(replay.httpStatus).toBe(200);
    expect(replay.body).toMatchObject({ status: 'sent', duplicate: true });
    expect(replay.body).not.toHaveProperty('telegram');
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(0);

    // Telegram cache was untouched, so a later explicit Telegram channel sends.
    const laterTelegram = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });
    expect(laterTelegram.httpStatus).toBe(200);
    expect(laterTelegram.body).toMatchObject({ status: 'sent', channel: 'telegram' });
    expect(telegram.primaryCalls).toHaveLength(1);
  });

  it('channel="whatsapp" reports fallback "disabled" on failure even when Telegram is configured', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    transport.handler = async () => {
      throw new WaSendError('send_error', 'permanent reject', { retryable: false });
    };

    const outcome = await service.send({
      channel: 'whatsapp',
      to: [GROUP, GROUP_B],
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });

    expect(outcome.httpStatus).toBe(502);
    expect(outcome.body).toEqual({
      status: 'failed',
      channel: 'whatsapp',
      error: 'send_error',
      fallback: 'disabled',
      results: [
        { to: GROUP, status: 'failed', error: 'send_error', fallback: 'disabled' },
        { to: GROUP_B, status: 'failed', error: 'send_error', fallback: 'disabled' },
      ],
    });
    expect(telegram.primaryCalls).toHaveLength(0);
    expect(telegram.fallbackTexts).toHaveLength(0);
  });

  it('channel="telegram" sends only via Telegram without WhatsApp/to and forwards threadId/button', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });
    const button = { text: 'Lihat Tiket', url: 'https://ops.example.com/tickets/T-1' };

    const outcome = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.body).toEqual({
      status: 'sent',
      channel: 'telegram',
      messageId: 'TG-1',
      sentAt: new Date(Date.parse('2026-01-15T08:00:00.000Z')).toISOString(),
    });
    expect(outcome.body).not.toHaveProperty('duplicate');
    expect(transport.calls).toHaveLength(0);
    expect(transport.composingCalls).toHaveLength(0);
    expect(telegram.primaryCalls).toHaveLength(1);
    expect(telegram.primaryCalls[0]).toMatchObject({
      text: TICKET_MESSAGE,
      threadId: 123,
      button,
    });

    const replay = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
      threadId: 123,
      button,
    });
    expect(replay.httpStatus).toBe(200);
    expect(replay.body).toEqual({ ...outcome.body, duplicate: true });
    expect(telegram.primaryCalls).toHaveLength(1);
    expect(transport.calls).toHaveLength(0);
  });

  it('shares the Telegram idempotency key between channel="telegram" and channel="both" mirror', async () => {
    const { service, transport, telegram } = createHarness({ telegramEnabled: true });

    const telegramFirst = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });
    expect(telegramFirst.body).toMatchObject({ status: 'sent', channel: 'telegram' });
    expect(telegram.primaryCalls).toHaveLength(1);

    const bothAfter = await service.send({
      channel: 'both',
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });
    expect(bothAfter.httpStatus).toBe(200);
    expect(bothAfter.body).toMatchObject({
      status: 'sent',
      channel: 'whatsapp',
      telegram: 'duplicate',
    });
    expect(transport.calls).toHaveLength(1);
    expect(telegram.primaryCalls).toHaveLength(1);

    const bothFirst = await service.send({
      channel: 'both',
      to: GROUP,
      message: TICKET_MESSAGE,
      ticketId: 'T-2',
    });
    expect(bothFirst.body).toMatchObject({ status: 'sent', telegram: 'sent' });
    expect(telegram.primaryCalls).toHaveLength(2);

    const telegramAfter = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-2',
    });
    expect(telegramAfter.httpStatus).toBe(200);
    expect(telegramAfter.body).toMatchObject({ status: 'sent', channel: 'telegram', duplicate: true });
    expect(telegram.primaryCalls).toHaveLength(2);
  });

  it('channel="telegram" returns 503 telegram_disabled when Telegram credentials are missing', async () => {
    const { service, transport, telegram } = createHarness(); // disabled

    const outcome = await service.send({
      channel: 'telegram',
      message: TICKET_MESSAGE,
      ticketId: 'T-1',
    });

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.body).toEqual({
      status: 'failed',
      error: 'telegram_disabled',
      fallback: 'disabled',
    });
    expect(transport.calls).toHaveLength(0);
    expect(telegram.primaryCalls).toHaveLength(0);
  });
});
