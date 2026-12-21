import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { IdempotencyStore } from '../src/idempotency.js';
import { createLogger } from '../src/logger.js';
import { TelegramOnlySender } from '../src/send-telegram.js';
import { TelegramNotifier, type FetchLike } from '../src/telegram.js';
import type { TelegramSendSuccessResponse } from '../src/types.js';

/**
 * Full-stack tests for POST /send?threadId=... in TELEGRAM_ONLY mode:
 * HTTP (Express + zod) -> TelegramOnlySender (idempotency, retries) ->
 * TelegramNotifier -> fake Telegram Bot API fetch.
 */

const TOKEN = 'test-token-0123456789abcdef';
const CHAT_ID = '-1001234567890';
const BOT_TOKEN = '123456:fake-bot-token-for-tests';
const MESSAGE = '🎫 TIKET BARU\nJudul: Printer lantai 2 macet';

interface TelegramCall {
  url: string;
  body: Record<string, unknown>;
}

type TelegramResponder = (call: { index: number; body: Record<string, unknown> }) => Response | Promise<Response>;

function makeConfig(): AppConfig {
  return {
    apiToken: TOKEN,
    host: '127.0.0.1',
    port: 0,
    authDir: './auth_state',
    sendTimeoutMs: 1_000,
    minGapMs: 0,
    maxRetries: 2,
    telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
    telegramOnly: true,
    rateLimit: { windowMs: 60_000, max: 1_000 },
    trustProxy: 0,
    logLevel: 'silent',
  };
}

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function startStack(respond?: TelegramResponder) {
  const calls: TelegramCall[] = [];
  const responder: TelegramResponder =
    respond ??
    (({ index }) =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 4242 + index } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body });
    return await responder({ index: calls.length, body });
  };

  const logger = createLogger('silent');
  const telegram = new TelegramNotifier(BOT_TOKEN, CHAT_ID, logger.child({ component: 'telegram' }), fetchImpl);
  const sender = new TelegramOnlySender({
    telegram,
    idempotency: new IdempotencyStore<TelegramSendSuccessResponse>(24 * 60 * 60 * 1000),
    logger: logger.child({ component: 'send' }),
    sendTimeoutMs: 1_000,
    minGapMs: 0,
    maxRetries: 2,
    retryDelayMs: () => 1,
  });
  const whatsapp = {
    getStatus: () => 'telegram_only' as const,
    getQr: () => null,
    listGroups: async () => [],
  };
  const app = createApp({
    config: makeConfig(),
    logger: logger.child({ component: 'http' }),
    sendService: sender,
    whatsapp,
  });

  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const postSend = (body: unknown) =>
    fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });

  return { baseUrl, calls, postSend };
}

const validMessageResponse = (messageId: string, sentAt: string) => ({
  status: 'sent',
  channel: 'telegram',
  messageId,
  sentAt,
});

describe('POST /send threadId - full stack (Telegram-only)', () => {
  it('1. without threadId: succeeds and calls Telegram WITHOUT message_thread_id', async () => {
    const { calls, postSend } = await startStack();

    const res = await postSend({ ticketId: 'T-1', message: MESSAGE });
    const payload = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(payload).toEqual(validMessageResponse('4243', payload.sentAt as string));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(calls[0]!.body).toEqual({
      chat_id: CHAT_ID,
      text: MESSAGE,
      disable_web_page_preview: true,
    });
    expect(calls[0]!.body).not.toHaveProperty('message_thread_id');
    expect(calls[0]!.body).not.toHaveProperty('parse_mode');
  });

  it('2. integer threadId: sends the right message_thread_id and keeps the response shape', async () => {
    const { calls, postSend } = await startStack();

    const res = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 12345 });
    const payload = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(payload).toEqual(validMessageResponse('4243', payload.sentAt as string));
    expect(Object.keys(payload).sort()).toEqual(['channel', 'messageId', 'sentAt', 'status']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      chat_id: CHAT_ID,
      text: MESSAGE,
      disable_web_page_preview: true,
      message_thread_id: 12345,
    });
    expect(calls[0]!.body).not.toHaveProperty('parse_mode');
  });

  it('3. digit string threadId: accepted and converted to a number', async () => {
    const { calls, postSend } = await startStack();

    const res = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: '456' });

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.message_thread_id).toBe(456);
    expect(typeof calls[0]!.body.message_thread_id).toBe('number');
  });

  it('4. invalid threadId values: 400 invalid_request, exact issue, Telegram never called', async () => {
    const { calls, postSend } = await startStack();
    const invalidValues: unknown[] = [0, -1, 'abc', 1.5, {}, [], true, '0', '-7', '1.5', '99999999999999999999'];

    for (const threadId of invalidValues) {
      const res = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId });
      expect(res.status, JSON.stringify(threadId)).toBe(400);
      expect(await res.json(), JSON.stringify(threadId)).toEqual({
        error: 'invalid_request',
        issues: [{ path: 'threadId', message: 'threadId must be a positive integer' }],
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('5. replay with the same ticketId + message + threadId: duplicate:true, no second Telegram call', async () => {
    const { calls, postSend } = await startStack();

    const first = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 12345 });
    const firstBody = (await first.json()) as Record<string, unknown>;
    const replay = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: '12345' });
    const replayBody = (await replay.json()) as Record<string, unknown>;

    expect(first.status).toBe(200);
    expect(firstBody).not.toHaveProperty('duplicate');
    expect(replay.status).toBe(200);
    expect(replayBody).toEqual({ ...firstBody, duplicate: true });
    expect(calls).toHaveLength(1);
  });

  it('6. same ticketId + message to a different threadId: both delivered to their own topic', async () => {
    const { calls, postSend } = await startStack();

    const toNewTickets = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 111 });
    const toTechnicianActivity = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 222 });
    const bodyA = (await toNewTickets.json()) as Record<string, unknown>;
    const bodyB = (await toTechnicianActivity.json()) as Record<string, unknown>;

    expect(toNewTickets.status).toBe(200);
    expect(toTechnicianActivity.status).toBe(200);
    expect(bodyA).not.toHaveProperty('duplicate');
    expect(bodyB).not.toHaveProperty('duplicate');
    expect(calls.map((call) => call.body.message_thread_id)).toEqual([111, 222]);
    expect(calls.map((call) => call.body.text)).toEqual([MESSAGE, MESSAGE]);
  });

  it('7. idempotency without threadId keeps working, and is separate from the topic bucket', async () => {
    const { calls, postSend } = await startStack();

    const legacyFirst = await postSend({ ticketId: 'T-1', message: MESSAGE });
    const legacyFirstBody = (await legacyFirst.json()) as Record<string, unknown>;
    const legacyReplay = await postSend({ ticketId: 'T-1', message: MESSAGE });
    const legacyReplayBody = (await legacyReplay.json()) as Record<string, unknown>;
    const toTopic = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 12345 });
    const toTopicBody = (await toTopic.json()) as Record<string, unknown>;
    const topicReplay = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 12345 });
    const topicReplayBody = (await topicReplay.json()) as Record<string, unknown>;

    expect(legacyFirst.status).toBe(200);
    expect(legacyFirstBody).not.toHaveProperty('duplicate');
    expect(legacyReplayBody).toEqual({ ...legacyFirstBody, duplicate: true });
    expect(toTopic.status).toBe(200);
    expect(toTopicBody).not.toHaveProperty('duplicate');
    expect(topicReplayBody).toEqual({ ...toTopicBody, duplicate: true });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).not.toHaveProperty('message_thread_id');
    expect(calls[1]!.body.message_thread_id).toBe(12345);
  });

  it('maps Telegram topic errors (400 message thread not found) to 502 send_error without retry and without caching', async () => {
    const { calls, postSend } = await startStack(({ index }) => {
      if (index === 1) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 5000 + index } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const failed = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 999 });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ status: 'failed', error: 'send_error', fallback: 'telegram_failed' });
    expect(calls).toHaveLength(1); // permanent 400: no retry

    // Failure was not cached: the same request is attempted again and can succeed.
    const retried = await postSend({ ticketId: 'T-1', message: MESSAGE, threadId: 999 });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ status: 'sent', channel: 'telegram', messageId: '5002' });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.message_thread_id).toBe(999);
  });
});
