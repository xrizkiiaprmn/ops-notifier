import { DisconnectReason } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { buildSystemAlert } from '../src/alerts.js';
import { reconnectPolicy } from '../src/whatsapp.js';

const base = {
  error: undefined,
  statusCode: undefined,
  initiatedBy: 'transport' as const,
  attempt: 1,
  isLoggedIn: true,
};

describe('reconnectPolicy', () => {
  it('reconnects immediately after pairing (restartRequired 515)', () => {
    expect(reconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired })).toBe(0);
  });

  it('never reconnects on loggedOut, forbidden, multideviceMismatch or connectionReplaced', () => {
    for (const code of [401, 403, 411, 440]) {
      expect(reconnectPolicy({ ...base, statusCode: code, initiatedBy: 'server' }), String(code)).toBe(false);
    }
  });

  it('stops when we disconnect a paired session ourselves', () => {
    expect(reconnectPolicy({ ...base, statusCode: 428, initiatedBy: 'local', isLoggedIn: true })).toBe(false);
  });

  it('backs off exponentially: 1s, 2s, 4s, ... capped at 30s plus up to 250ms jitter', () => {
    const expectedBase: Array<[number, number]> = [
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
      [4, 8_000],
      [5, 16_000],
      [6, 30_000],
      [12, 30_000],
    ];
    for (const [attempt, expected] of expectedBase) {
      const delay = reconnectPolicy({ ...base, statusCode: DisconnectReason.connectionLost, attempt });
      expect(typeof delay).toBe('number');
      const ms = delay as number;
      expect(ms, `attempt ${attempt}`).toBeGreaterThanOrEqual(expected);
      expect(ms, `attempt ${attempt}`).toBeLessThan(expected + 250);
    }
  });

  it('keeps retrying with backoff while still unpaired (QR refs exhausted) so a fresh QR appears', () => {
    const delay = reconnectPolicy({
      ...base,
      statusCode: DisconnectReason.timedOut,
      initiatedBy: 'local',
      isLoggedIn: false,
      attempt: 2,
    });
    expect(delay).not.toBe(false);
    expect(delay as number).toBeGreaterThanOrEqual(2_000);
    expect(delay as number).toBeLessThan(2_250);
  });
});

describe('buildSystemAlert', () => {
  it('asks for QR pairing when status becomes needs_qr', () => {
    const text = buildSystemAlert({ previous: 'connecting', current: 'needs_qr' });
    expect(text).toContain('QR');
    expect(text).toContain('/qr');
  });

  it('explains how to recover from logged_out 401, 440 and unknown codes', () => {
    const loggedOut = buildSystemAlert({ previous: 'connected', current: 'logged_out', reasonCode: 401 });
    expect(loggedOut).toContain('auth_state');
    expect(loggedOut).toContain('401');

    const replaced = buildSystemAlert({ previous: 'connected', current: 'logged_out', reasonCode: 440 });
    expect(replaced).toContain('satu instance');

    const other = buildSystemAlert({ previous: 'connecting', current: 'logged_out' });
    expect(other).toContain('Auto-reconnect dimatikan');
  });
});
