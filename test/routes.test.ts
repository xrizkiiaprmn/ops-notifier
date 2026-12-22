import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import { createSilentLogger } from '../src/logger.js';
import type {
  GroupInfo,
  QrInfo,
  SendOutcome,
  SendRequestInput,
  ServiceStatus,
} from '../src/types.js';

const TOKEN = 'test-token-0123456789abcdef';
const GROUP = '120363012345678901@g.us';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiToken: TOKEN,
    host: '127.0.0.1',
    port: 0,
    authDir: './auth_state',
    sendTimeoutMs: 15_000,
    minGapMs: 1_500,
    maxRetries: 2,
    telegram: null,
    telegramOnly: false,
    rateLimit: { windowMs: 60_000, max: 100 },
    trustProxy: 0,
    logLevel: 'silent',
    ...overrides,
  };
}

class FakeSendService {
  readonly inputs: SendRequestInput[] = [];
  outcome: SendOutcome = {
    httpStatus: 200,
    body: { status: 'sent', channel: 'whatsapp', messageId: 'MSG-1', sentAt: '2026-01-15T08:00:00.000Z' },
  };
  lastSentAt: string | null = '2026-01-15T08:00:00.000Z';

  async send(input: SendRequestInput): Promise<SendOutcome> {
    this.inputs.push(input);
    return this.outcome;
  }

  getLastSentAt(): string | null {
    return this.lastSentAt;
  }
}

class FakeWhatsApp {
  status: ServiceStatus = 'connected';
  qr: QrInfo | null = null;
  groups: GroupInfo[] = [];
  groupsError: Error | null = null;

  getStatus(): ServiceStatus {
    return this.status;
  }

  getQr(): QrInfo | null {
    return this.qr;
  }

  async listGroups(): Promise<GroupInfo[]> {
    if (this.groupsError) throw this.groupsError;
    return this.groups;
  }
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

async function startApp(configOverrides: Partial<AppConfig> = {}) {
  const config = makeConfig(configOverrides);
  const sendService = new FakeSendService();
  const whatsapp = new FakeWhatsApp();
  const app = createApp({ config, logger: createSilentLogger(), sendService, whatsapp });
  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return { baseUrl, sendService, whatsapp };
}

const authHeaders = { authorization: `Bearer ${TOKEN}` };

async function postJson(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = authHeaders) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('authentication', () => {
  it('serves GET /health without auth and returns only { ok: true }', async () => {
    const { baseUrl } = await startApp();
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('rejects missing, malformed and wrong tokens on every other endpoint', async () => {
    const { baseUrl } = await startApp();

    const badHeaders: Array<Record<string, string>> = [
      {},
      { authorization: TOKEN },
      { authorization: 'Basic abc' },
      { authorization: 'Bearer wrong-token' },
      { authorization: `Bearer ${TOKEN}x` },
      { authorization: 'Bearer ' },
    ];
    for (const headers of badHeaders) {
      const res = await fetch(`${baseUrl}/status`, { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }

    // Unknown routes are protected too.
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(401);
  });

  it('accepts the configured token and returns the status payload', async () => {
    const { baseUrl, whatsapp, sendService } = await startApp();
    whatsapp.status = 'connected';
    sendService.lastSentAt = '2026-01-15T08:00:00.000Z';

    const res = await fetch(`${baseUrl}/status`, { headers: authHeaders });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'connected', lastSentAt: '2026-01-15T08:00:00.000Z' });
  });
});

describe('POST /send', () => {
  it('uses DEFAULT_GROUP_JID when "to" is omitted and forwards ticketId + message intact', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    const message = 'Halo teknisi,\n  tiket baru #55  ';

    const res = await postJson(baseUrl, '/send', { message, ticketId: ' T-55 ' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sendService.outcome.body);
    expect(sendService.inputs).toEqual([{ to: GROUP, message, ticketId: 'T-55' }]);
  });

  it('accepts an explicit array of group JIDs and forwards it as an array', async () => {
    const otherGroup = '120363099999999999@g.us';
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    sendService.outcome = {
      httpStatus: 200,
      body: {
        status: 'sent',
        channel: 'whatsapp',
        results: [
          { to: GROUP, status: 'sent', channel: 'whatsapp', messageId: 'MSG-1', sentAt: '2026-01-15T08:00:00.000Z' },
          { to: otherGroup, status: 'sent', channel: 'whatsapp', messageId: 'MSG-2', sentAt: '2026-01-15T08:00:00.000Z' },
        ],
      },
    };

    const res = await postJson(baseUrl, '/send', { to: [GROUP, otherGroup], message: 'tes' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sendService.outcome.body);
    expect(sendService.inputs).toEqual([{ to: [GROUP, otherGroup], message: 'tes' }]);
  });

  it('uses DEFAULT_GROUP_JIDS (array) when "to" is omitted and keeps single-item arrays as string', async () => {
    const otherGroup = '120363099999999999@g.us';
    const multi = await startApp({ defaultGroupJids: [GROUP, otherGroup] });
    let res = await postJson(multi.baseUrl, '/send', { message: 'tes' });
    expect(res.status).toBe(200);
    expect(multi.sendService.inputs).toEqual([{ to: [GROUP, otherGroup], message: 'tes' }]);

    const single = await startApp({ defaultGroupJid: GROUP });
    res = await postJson(single.baseUrl, '/send', { to: [GROUP], message: 'tes' });
    expect(res.status).toBe(200);
    expect(single.sendService.inputs).toEqual([{ to: GROUP, message: 'tes' }]);
  });

  it('rejects invalid "to" arrays with 400 and never calls the send service', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    const otherGroup = '120363099999999999@g.us';
    const invalidArrays: unknown[] = [
      [],
      [GROUP, GROUP],
      [GROUP, 'not-a-jid'],
      [GROUP, '628123456789@s.whatsapp.net'],
      Array.from({ length: 11 }, (_, index) => `1203630123456789${String(index).padStart(2, '0')}@g.us`),
    ];

    for (const to of invalidArrays) {
      const res = await postJson(baseUrl, '/send', { to, message: 'tes' });
      expect(res.status, JSON.stringify(to)).toBe(400);
      const payload = (await res.json()) as { error: string; issues: Array<{ path: string }> };
      expect(payload.error).toBe('invalid_request');
      expect(payload.issues[0]!.path).toMatch(/^to/);
    }
    expect(sendService.inputs).toHaveLength(0);
  });

  it('passes through multi-target 207 partial responses', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    const body: SendOutcome['body'] = {
      status: 'partial',
      channel: 'whatsapp',
      fallback: 'telegram_sent',
      results: [
        { to: GROUP, status: 'sent', channel: 'whatsapp', messageId: 'MSG-1', sentAt: '2026-01-15T08:00:00.000Z' },
        {
          to: '120363099999999999@g.us',
          status: 'failed',
          error: 'send_error',
          fallback: 'telegram_sent',
        },
      ],
    };
    sendService.outcome = { httpStatus: 207, body };

    const res = await postJson(baseUrl, '/send', { to: [GROUP, '120363099999999999@g.us'], message: 'tes' });

    expect(res.status).toBe(207);
    expect(await res.json()).toEqual(body);
  });

  it('forwards explicit channel values and validates invalid channel', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    let res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'both' });
    expect(res.status).toBe(200);
    expect(sendService.inputs[0]).toEqual({ to: GROUP, message: 'tes', channel: 'both' });

    res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'whatsapp' });
    expect(res.status).toBe(200);
    expect(sendService.inputs[1]).toEqual({ to: GROUP, message: 'tes', channel: 'whatsapp' });

    res = await postJson(baseUrl, '/send', { message: 'tes', channel: '' });
    expect(res.status).toBe(200);
    expect(sendService.inputs[2]).toEqual({ to: GROUP, message: 'tes' });
    expect(sendService.inputs[2]).not.toHaveProperty('channel');

    const before = sendService.inputs.length;
    res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'sms' });
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string; issues: Array<{ path: string }> };
    expect(payload.error).toBe('invalid_request');
    expect(payload.issues.some((issue) => issue.path === 'channel')).toBe(true);
    expect(sendService.inputs).toHaveLength(before);
  });

  it('channel="telegram" does not require "to" and forwards threadId/button without whatsapp targets', async () => {
    const { baseUrl, sendService } = await startApp();
    const button = { text: 'Lihat Tiket', url: 'https://ops.example.com/tickets/T-1' };
    sendService.outcome = {
      httpStatus: 200,
      body: { status: 'sent', channel: 'telegram', messageId: 'TG-1', sentAt: '2026-01-15T08:00:00.000Z' },
    };

    const res = await postJson(baseUrl, '/send', {
      message: 'tes telegram',
      ticketId: 'T-1',
      channel: 'telegram',
      threadId: '123',
      button,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sendService.outcome.body);
    expect(sendService.inputs).toEqual([
      { message: 'tes telegram', ticketId: 'T-1', channel: 'telegram', threadId: 123, button },
    ]);
    expect(sendService.inputs[0]).not.toHaveProperty('to');
  });

  it('channel="whatsapp" still requires "to" in WhatsApp mode when no default is configured', async () => {
    const { baseUrl, sendService } = await startApp();

    const res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'whatsapp' });

    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string; issues: Array<{ path: string }> };
    expect(payload.error).toBe('invalid_request');
    expect(payload.issues[0]!.path).toBe('to');
    expect(sendService.inputs).toHaveLength(0);
  });

  it('accepts an explicit group JID in "to" (overriding the default)', async () => {
    const otherGroup = '120363099999999999@g.us';
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    const res = await postJson(baseUrl, '/send', { to: otherGroup, message: 'tes' });

    expect(res.status).toBe(200);
    expect(sendService.inputs[0]).toEqual({ to: otherGroup, message: 'tes' });
  });

  it('treats empty optional fields as absent', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    const res = await postJson(baseUrl, '/send', { to: '', message: 'tes', ticketId: '' });

    expect(res.status).toBe(200);
    expect(sendService.inputs[0]).toEqual({ to: GROUP, message: 'tes' });
  });

  it('forwards an integer threadId as-is', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    const res = await postJson(baseUrl, '/send', { message: 'tes', ticketId: 'T-1', threadId: 12345 });

    expect(res.status).toBe(200);
    expect(sendService.inputs).toEqual([{ to: GROUP, message: 'tes', ticketId: 'T-1', threadId: 12345 }]);
    expect(typeof sendService.inputs[0]!.threadId).toBe('number');
  });

  it('accepts a positive digit string threadId and normalizes it to a number', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    const cases: Array<[string, number]> = [
      ['123', 123],
      [' 456 ', 456],
      ['9007199254740991', 9007199254740991],
    ];

    for (const [raw, expected] of cases) {
      sendService.inputs.length = 0;
      const res = await postJson(baseUrl, '/send', { message: 'tes', threadId: raw });
      expect(res.status, raw).toBe(200);
      expect(sendService.inputs[0]!.threadId, raw).toBe(expected);
      expect(typeof sendService.inputs[0]!.threadId, raw).toBe('number');
    }
  });

  it('treats null, empty and whitespace-only threadId as absent', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    for (const value of [null, '', '   ']) {
      sendService.inputs.length = 0;
      const res = await postJson(baseUrl, '/send', { message: 'tes', threadId: value });
      expect(res.status, JSON.stringify(value)).toBe(200);
      expect(sendService.inputs[0], JSON.stringify(value)).not.toHaveProperty('threadId');
    }
  });

  it('rejects invalid threadId with 400 invalid_request and the exact issue message', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });
    const invalidValues: unknown[] = [
      0,
      -1,
      1.5,
      '0',
      '-1',
      'abc',
      '1.5',
      '1e3',
      '+5',
      '99999999999999999999',
      true,
      {},
      [123],
    ];

    for (const threadId of invalidValues) {
      const res = await postJson(baseUrl, '/send', { message: 'tes', threadId });
      expect(res.status, JSON.stringify(threadId)).toBe(400);
      expect(await res.json(), JSON.stringify(threadId)).toEqual({
        error: 'invalid_request',
        issues: [{ path: 'threadId', message: 'threadId must be a positive integer' }],
      });
    }
    expect(sendService.inputs).toHaveLength(0);
  });

  it('rejects invalid input with HTTP 400 and never calls the send service', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    const cases: Array<{ body: unknown; path: string }> = [
      { body: {}, path: 'message' },
      { body: { message: '' }, path: 'message' },
      { body: { message: '   \n ' }, path: 'message' },
      { body: { message: 123 }, path: 'message' },
      { body: { message: 'ok', to: '628123456789@s.whatsapp.net' }, path: 'to' },
      { body: { message: 'ok', to: 'grup-bukan-jid' }, path: 'to' },
      { body: { message: 'ok', to: '12345@broadcast' }, path: 'to' },
      { body: { message: 'ok', ticketId: 42 }, path: 'ticketId' },
      { body: { message: 'ok', ticketId: 'x'.repeat(129) }, path: 'ticketId' },
      { body: { message: 'ok', ticketId: 'T-1\u000023' }, path: 'ticketId' },
      { body: { message: 'ok', ticketId: 'T-1\n23' }, path: 'ticketId' },
    ];

    for (const testCase of cases) {
      const res = await postJson(baseUrl, '/send', testCase.body);
      expect(res.status, JSON.stringify(testCase.body)).toBe(400);
      const payload = (await res.json()) as { error: string; issues: Array<{ path: string }> };
      expect(payload.error).toBe('invalid_request');
      expect(payload.issues.some((issue) => issue.path === testCase.path)).toBe(true);
    }
    expect(sendService.inputs).toHaveLength(0);
  });

  it('returns 400 when "to" is omitted and DEFAULT_GROUP_JID is not configured', async () => {
    const { baseUrl, sendService } = await startApp();

    const res = await postJson(baseUrl, '/send', { message: 'tes' });

    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string; issues: Array<{ path: string }> };
    expect(payload.error).toBe('invalid_request');
    expect(payload.issues[0]!.path).toBe('to');
    expect(sendService.inputs).toHaveLength(0);
  });

  it('passes through failed responses with 502 / 503 / 504 and the fallback field', async () => {
    const { baseUrl, sendService } = await startApp({ defaultGroupJid: GROUP });

    const failures: Array<[SendOutcome['httpStatus'], SendOutcome['body']]> = [
      [502, { status: 'failed', error: 'send_error', fallback: 'telegram_sent' }],
      [503, { status: 'failed', error: 'whatsapp_disconnected', fallback: 'disabled' }],
      [504, { status: 'failed', error: 'send_timeout', fallback: 'telegram_failed' }],
    ];

    for (const [httpStatus, body] of failures) {
      sendService.outcome = { httpStatus, body };
      const res = await postJson(baseUrl, '/send', { message: 'tes' });
      expect(res.status).toBe(httpStatus);
      expect(await res.json()).toEqual(body);
    }
  });

  it('returns 400 invalid_json for malformed JSON bodies', async () => {
    const { baseUrl } = await startApp({ defaultGroupJid: GROUP });

    const res = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: '{"message": "terpotong',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_json' });
  });
});

describe('GET /qr and GET /groups', () => {
  it('serves QR data only while status is needs_qr', async () => {
    const { baseUrl, whatsapp } = await startApp();

    whatsapp.status = 'connected';
    whatsapp.qr = { qr: 'raw-qr', dataUrl: 'data:image/png;base64,AAA', updatedAt: '2026-01-15T08:00:00.000Z' };
    let res = await fetch(`${baseUrl}/qr`, { headers: authHeaders });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: 'connected', error: 'qr_not_available' });

    whatsapp.status = 'needs_qr';
    res = await fetch(`${baseUrl}/qr`, { headers: authHeaders });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'needs_qr',
      qr: 'raw-qr',
      dataUrl: 'data:image/png;base64,AAA',
      updatedAt: '2026-01-15T08:00:00.000Z',
    });
  });

  it('lists groups when connected', async () => {
    const { baseUrl, whatsapp } = await startApp();
    whatsapp.groups = [{ jid: GROUP, name: 'Teknisi', participants: 12 }];

    const res = await fetch(`${baseUrl}/groups`, { headers: authHeaders });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ groups: [{ jid: GROUP, name: 'Teknisi', participants: 12 }] });
  });

  it('returns 503 when not connected and 502 when the group query fails', async () => {
    const { baseUrl, whatsapp } = await startApp();

    whatsapp.status = 'connecting';
    let res = await fetch(`${baseUrl}/groups`, { headers: authHeaders });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'connecting', error: 'whatsapp_disconnected' });

    whatsapp.status = 'connected';
    whatsapp.groupsError = new Error('query timed out');
    res = await fetch(`${baseUrl}/groups`, { headers: authHeaders });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ status: 'connected', error: 'group_fetch_failed' });
  });
});

describe('rate limit and unknown routes', () => {
  it('returns 429 rate_limited once the per-window limit is exceeded', async () => {
    const { baseUrl } = await startApp({ rateLimit: { windowMs: 60_000, max: 2 } });

    expect((await fetch(`${baseUrl}/status`, { headers: authHeaders })).status).toBe(200);
    expect((await fetch(`${baseUrl}/status`, { headers: authHeaders })).status).toBe(200);

    const limited = await fetch(`${baseUrl}/status`, { headers: authHeaders });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });

    // /health is never rate limited.
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });

  it('returns 404 JSON for unknown authenticated routes', async () => {
    const { baseUrl } = await startApp();
    const res = await fetch(`${baseUrl}/nope`, { headers: authHeaders });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});

describe('TELEGRAM_ONLY mode', () => {
  it('accepts POST /send without "to" or DEFAULT_GROUP_JID and passes the Telegram success through', async () => {
    const { baseUrl, sendService, whatsapp } = await startApp({ telegramOnly: true });
    whatsapp.status = 'telegram_only';
    sendService.outcome = {
      httpStatus: 200,
      body: { status: 'sent', channel: 'telegram', messageId: '55', sentAt: '2026-01-15T08:00:00.000Z' },
    };

    const res = await postJson(baseUrl, '/send', { ticketId: 'T-1', message: 'tes telegram' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sendService.outcome.body);
    expect(sendService.inputs).toEqual([{ message: 'tes telegram', ticketId: 'T-1' }]);
    expect(sendService.inputs[0]).not.toHaveProperty('to');
  });

  it('forwards threadId in Telegram-only mode without requiring "to"', async () => {
    const { baseUrl, sendService } = await startApp({ telegramOnly: true });
    sendService.outcome = {
      httpStatus: 200,
      body: { status: 'sent', channel: 'telegram', messageId: '55', sentAt: '2026-01-15T08:00:00.000Z' },
    };

    const res = await postJson(baseUrl, '/send', { ticketId: 'T-1', message: 'tes telegram', threadId: '321' });

    expect(res.status).toBe(200);
    expect(sendService.inputs).toEqual([{ message: 'tes telegram', ticketId: 'T-1', threadId: 321 }]);
    expect(sendService.inputs[0]).not.toHaveProperty('to');
  });

  it('still validates the body and passes Telegram failures through', async () => {
    const { baseUrl, sendService } = await startApp({ telegramOnly: true });
    let res = await postJson(baseUrl, '/send', {});
    expect(res.status).toBe(400);
    expect(sendService.inputs).toHaveLength(0);

    sendService.outcome = {
      httpStatus: 502,
      body: { status: 'failed', error: 'send_error', fallback: 'telegram_failed' },
    };
    res = await postJson(baseUrl, '/send', { message: 'tes' });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(sendService.outcome.body);
  });

  it('rejects channel="whatsapp" in TELEGRAM_ONLY mode and accepts telegram/both', async () => {
    const { baseUrl, sendService, whatsapp } = await startApp({ telegramOnly: true });
    whatsapp.status = 'telegram_only';
    sendService.outcome = {
      httpStatus: 200,
      body: { status: 'sent', channel: 'telegram', messageId: '55', sentAt: '2026-01-15T08:00:00.000Z' },
    };

    let res = await postJson(baseUrl, '/send', {
      message: 'tes',
      ticketId: 'T-1',
      channel: 'whatsapp',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid_request',
      issues: [
        {
          path: 'channel',
          message: 'channel "whatsapp" is not available when TELEGRAM_ONLY=true',
        },
      ],
    });
    expect(sendService.inputs).toHaveLength(0);

    res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'telegram', threadId: 12 });
    expect(res.status).toBe(200);
    expect(sendService.inputs[0]).toEqual({ message: 'tes', channel: 'telegram', threadId: 12 });
    expect(sendService.inputs[0]).not.toHaveProperty('to');

    res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'both' });
    expect(res.status).toBe(200);
    expect(sendService.inputs[1]).toEqual({ message: 'tes', channel: 'both' });
    expect(sendService.inputs[1]).not.toHaveProperty('to');

    res = await postJson(baseUrl, '/send', { message: 'tes', channel: 'sms' });
    expect(res.status).toBe(400);
    const payload = (await res.json()) as { issues: Array<{ path: string }> };
    expect(payload.issues.some((issue) => issue.path === 'channel')).toBe(true);
  });

  it('reports status telegram_only and disables the WhatsApp-only endpoints', async () => {
    const { baseUrl, whatsapp } = await startApp({ telegramOnly: true });
    whatsapp.status = 'telegram_only';

    const statusRes = await fetch(`${baseUrl}/status`, { headers: authHeaders });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ status: 'telegram_only', lastSentAt: '2026-01-15T08:00:00.000Z' });

    const qrRes = await fetch(`${baseUrl}/qr`, { headers: authHeaders });
    expect(qrRes.status).toBe(409);
    expect(await qrRes.json()).toEqual({ status: 'telegram_only', error: 'qr_not_available' });

    const groupsRes = await fetch(`${baseUrl}/groups`, { headers: authHeaders });
    expect(groupsRes.status).toBe(503);
    expect(await groupsRes.json()).toEqual({ status: 'telegram_only', error: 'whatsapp_disabled' });
  });
});
