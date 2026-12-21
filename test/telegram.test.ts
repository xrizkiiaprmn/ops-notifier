import { describe, expect, it } from 'vitest';
import { createSilentLogger } from '../src/logger.js';
import { TelegramNotifier, truncateForTelegram, type FetchLike } from '../src/telegram.js';

function fakeFetch(respond: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const calls: Array<{ url: string; body: Record<string, unknown>; init?: RequestInit }> = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown>, init });
    return await respond(url, init);
  };
  return { impl, calls };
}

describe('TelegramNotifier', () => {
  it('is disabled and never calls fetch when token or chat id is missing', async () => {
    const { impl, calls } = fakeFetch(() => new Response('{}', { status: 200 }));
    const notifier = new TelegramNotifier(null, null, createSilentLogger(), impl);

    expect(notifier.enabled).toBe(false);
    expect(await notifier.sendFallback('halo')).toBe('disabled');
    await notifier.sendSystemAlert('alert');
    expect(calls).toHaveLength(0);
  });

  it('sends the fallback message text to TELEGRAM_CHAT_ID and reports telegram_sent', async () => {
    const { impl, calls } = fakeFetch(() => new Response('{"ok":true}', { status: 200 }));
    const notifier = new TelegramNotifier('123:secret-token', '-100999', createSilentLogger(), impl);

    expect(notifier.enabled).toBe(true);
    expect(await notifier.sendFallback('Tiket baru #1')).toBe('telegram_sent');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.telegram.org/bot123:secret-token/sendMessage');
    expect(calls[0]!.body).toEqual({ chat_id: '-100999', text: 'Tiket baru #1', disable_web_page_preview: true });
  });

  it('reports telegram_failed on HTTP errors and network errors without throwing', async () => {
    const httpError = fakeFetch(() => new Response('{"ok":false,"description":"Bad Request"}', { status: 400 }));
    const notifierA = new TelegramNotifier('123:token', '-100999', createSilentLogger(), httpError.impl);
    expect(await notifierA.sendFallback('halo')).toBe('telegram_failed');

    const networkError = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    const notifierB = new TelegramNotifier('123:token', '-100999', createSilentLogger(), networkError.impl);
    expect(await notifierB.sendFallback('halo')).toBe('telegram_failed');

    const hanging = fakeFetch(() => Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    const notifierC = new TelegramNotifier('123:token', '-100999', createSilentLogger(), hanging.impl);
    await expect(notifierC.sendSystemAlert('alert')).resolves.toBeUndefined();
  });

  it('truncates messages longer than the Telegram 4096 character limit', async () => {
    const { impl, calls } = fakeFetch(() => new Response('{"ok":true}', { status: 200 }));
    const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

    const long = 'x'.repeat(5_000);
    expect(await notifier.sendFallback(long)).toBe('telegram_sent');
    const sent = calls[0]!.body.text as string;
    expect(sent).toHaveLength(4_096);
    expect(sent.endsWith('…')).toBe(true);
    expect(truncateForTelegram('pendek')).toBe('pendek');
  });

  describe('sendPrimary (TELEGRAM_ONLY mode)', () => {
    it('returns ok with the Telegram message_id from the response', async () => {
      const { impl, calls } = fakeFetch(
        () => new Response('{"ok":true,"result":{"message_id":4242,"chat":{"id":-100999}}}', { status: 200 }),
      );
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await expect(notifier.sendPrimary('Tiket baru #1')).resolves.toEqual({
        ok: true,
        messageId: '4242',
        retryable: false,
      });
      expect(calls[0]!.body.text).toBe('Tiket baru #1');
    });

    it('still succeeds when the 200 response body has no message_id', async () => {
      const { impl } = fakeFetch(() => new Response('not-json', { status: 200 }));
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);
      await expect(notifier.sendPrimary('halo')).resolves.toEqual({ ok: true, retryable: false });
    });

    it('classifies 4xx as permanent but 429, 5xx and network errors as retryable', async () => {
      const notifierFor = (respond: () => Response | Promise<Response>) =>
        new TelegramNotifier('123:token', '-100999', createSilentLogger(), fakeFetch(respond).impl);

      await expect(notifierFor(() => new Response('{"ok":false}', { status: 400 })).sendPrimary('x')).resolves.toEqual({
        ok: false,
        retryable: false,
      });
      await expect(notifierFor(() => new Response('{"ok":false}', { status: 403 })).sendPrimary('x')).resolves.toEqual({
        ok: false,
        retryable: false,
      });
      await expect(notifierFor(() => new Response('{"ok":false}', { status: 429 })).sendPrimary('x')).resolves.toEqual({
        ok: false,
        retryable: true,
      });
      await expect(notifierFor(() => new Response('{"ok":false}', { status: 502 })).sendPrimary('x')).resolves.toEqual({
        ok: false,
        retryable: true,
      });
      await expect(
        notifierFor(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))).sendPrimary('x'),
      ).resolves.toEqual({ ok: false, retryable: true });
    });

    it('caps the request timeout at 5 seconds and respects a smaller remaining budget', async () => {
      const { impl } = fakeFetch(() => new Response('{"ok":true,"result":{"message_id":1}}', { status: 200 }));
      const log = createSilentLogger();
      // AbortSignal.timeout() throws synchronously for values outside the valid range;
      // spy on it to capture the timeout each call actually uses.
      const original = AbortSignal.timeout;
      const seen: number[] = [];
      AbortSignal.timeout = (ms: number) => {
        seen.push(ms);
        return original.call(AbortSignal, ms);
      };
      try {
        const notifier = new TelegramNotifier('123:token', '-100999', log, impl);
        await notifier.sendPrimary('a', { timeoutMs: 250 });
        await notifier.sendPrimary('b', { timeoutMs: 60_000 });
        await notifier.sendPrimary('c');
      } finally {
        AbortSignal.timeout = original;
      }
      expect(seen).toEqual([250, 5_000, 5_000]);
    });

    it('omits message_thread_id entirely when no threadId is given (legacy payload)', async () => {
      const { impl, calls } = fakeFetch(() => new Response('{"ok":true,"result":{"message_id":1}}', { status: 200 }));
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await notifier.sendPrimary('halo');
      await notifier.sendPrimary('halo', { timeoutMs: 500 });
      await notifier.sendPrimary('halo', { timeoutMs: 500, threadId: undefined });

      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.body).toEqual({ chat_id: '-100999', text: 'halo', disable_web_page_preview: true });
        expect(call.body).not.toHaveProperty('message_thread_id');
      }
    });

    it('forwards threadId as message_thread_id, keeping plain text and no preview', async () => {
      const { impl, calls } = fakeFetch(
        () => new Response('{"ok":true,"result":{"message_id":77,"message_thread_id":12345}}', { status: 200 }),
      );
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await expect(notifier.sendPrimary('🎫 TIKET BARU', { threadId: 12345 })).resolves.toEqual({
        ok: true,
        messageId: '77',
        retryable: false,
      });
      expect(calls[0]!.body).toEqual({
        chat_id: '-100999',
        text: '🎫 TIKET BARU',
        disable_web_page_preview: true,
        message_thread_id: 12345,
      });
      expect(calls[0]!.body).not.toHaveProperty('parse_mode');
    });

    it('forwards optional inline URL button as reply_markup without parse_mode', async () => {
      const { impl, calls } = fakeFetch(
        () => new Response('{"ok":true,"result":{"message_id":88}}', { status: 200 }),
      );
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await expect(
        notifier.sendPrimary('🎫 TIKET BARU', {
          threadId: 2,
          button: { text: 'Lihat Tiket', url: 'https://ops.example.com/dashboard/tickets/t-1' },
        }),
      ).resolves.toEqual({ ok: true, messageId: '88', retryable: false });

      expect(calls[0]!.body).toEqual({
        chat_id: '-100999',
        text: '🎫 TIKET BARU',
        disable_web_page_preview: true,
        message_thread_id: 2,
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Lihat Tiket', url: 'https://ops.example.com/dashboard/tickets/t-1' }],
          ],
        },
      });
      expect(calls[0]!.body).not.toHaveProperty('parse_mode');
    });

    it('never sends message_thread_id from fallback or system alerts', async () => {
      const { impl, calls } = fakeFetch(() => new Response('{"ok":true,"result":{"message_id":1}}', { status: 200 }));
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await notifier.sendFallback('fallback');
      await notifier.sendSystemAlert('alert');

      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call.body).not.toHaveProperty('message_thread_id');
    });

    it('maps Telegram "message thread not found" (400) to a permanent failure', async () => {
      const { impl, calls } = fakeFetch(
        () =>
          new Response('{"ok":false,"error_code":400,"description":"Bad Request: message thread not found"}', {
            status: 400,
          }),
      );
      const notifier = new TelegramNotifier('123:token', '-100999', createSilentLogger(), impl);

      await expect(notifier.sendPrimary('halo', { threadId: 999 })).resolves.toEqual({ ok: false, retryable: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body.message_thread_id).toBe(999);
    });
  });
});
