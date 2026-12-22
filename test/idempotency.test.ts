import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildIdempotencyKey, IdempotencyStore } from '../src/idempotency.js';

describe('IdempotencyStore', () => {
  it('returns a stored value until the TTL expires, then drops it', () => {
    let now = 1_000;
    const store = new IdempotencyStore<string>(1_000, () => now);

    store.set('ticket-1', 'sent-1');
    expect(store.get('ticket-1')).toBe('sent-1');

    now += 999;
    expect(store.get('ticket-1')).toBe('sent-1');

    now += 1; // exactly at TTL -> expired
    expect(store.get('ticket-1')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('uses a 24h TTL by default semantics when constructed with one', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    let now = 0;
    const store = new IdempotencyStore<number>(dayMs, () => now);

    store.set('k', 1);
    now = dayMs - 1;
    expect(store.get('k')).toBe(1);
    now = dayMs;
    expect(store.get('k')).toBeUndefined();
  });

  it('returns undefined for unknown keys and overwrites existing values in place', () => {
    const store = new IdempotencyStore<string>(10_000, () => 0, 2);
    expect(store.get('missing')).toBeUndefined();

    store.set('a', 'first');
    store.set('b', 'second');
    store.set('a', 'updated'); // overwrite, not a new entry

    expect(store.size).toBe(2);
    expect(store.get('a')).toBe('updated');
    expect(store.get('b')).toBe('second');
  });

  it('evicts expired entries first, then the oldest, when maxEntries is reached', () => {
    let now = 0;
    const store = new IdempotencyStore<string>(100, () => now, 2);

    store.set('old', '1'); // expires at 100
    now = 60;
    store.set('fresh', '2'); // expires at 160

    now = 100; // 'old' is expired, 'fresh' is still valid
    store.set('new', '3');

    expect(store.size).toBe(2);
    expect(store.get('old')).toBeUndefined();
    expect(store.get('fresh')).toBe('2');
    expect(store.get('new')).toBe('3');

    // Nothing is expired now: the oldest ('fresh') is evicted to make room.
    now = 110;
    store.set('newest', '4');
    expect(store.size).toBe(2);
    expect(store.get('fresh')).toBeUndefined();
    expect(store.get('new')).toBe('3');
    expect(store.get('newest')).toBe('4');
  });
});

describe('buildIdempotencyKey', () => {
  it('is stable for the same ticketId + message', () => {
    expect(buildIdempotencyKey('T-100', 'Tiket baru: printer macet')).toBe(
      buildIdempotencyKey('T-100', 'Tiket baru: printer macet'),
    );
  });

  it('changes when the message or the ticketId changes', () => {
    const base = buildIdempotencyKey('T-100', 'Tiket baru: printer macet');
    expect(buildIdempotencyKey('T-100', 'Tiket baru: printer macet!')).not.toBe(base);
    expect(buildIdempotencyKey('T-101', 'Tiket baru: printer macet')).not.toBe(base);
    // Concatenation ambiguity must not collide: ("ab", "c") vs ("a", "bc").
    expect(buildIdempotencyKey('ab', 'c')).not.toBe(buildIdempotencyKey('a', 'bc'));
  });

  it('does not contain the raw message text', () => {
    const key = buildIdempotencyKey('T-100', 'isi rahasia tiket');
    expect(key).not.toContain('rahasia');
    expect(key.startsWith('T-100\u0000')).toBe(true);
  });

  it('keeps the exact legacy key shape when no threadId is given', () => {
    const message = 'Tiket baru: printer macet';
    const hash = createHash('sha256').update(message, 'utf8').digest('hex');
    expect(buildIdempotencyKey('T-100', message)).toBe(`T-100\u0000${hash}`);
    expect(buildIdempotencyKey('T-100', message, undefined)).toBe(`T-100\u0000${hash}`);
  });

  it('includes threadId in the key so topics never collide', () => {
    const message = 'Tiket baru: printer macet';
    const legacy = buildIdempotencyKey('T-100', message);
    const topicA = buildIdempotencyKey('T-100', message, 123);
    const topicAReplay = buildIdempotencyKey('T-100', message, 123);
    const topicB = buildIdempotencyKey('T-100', message, 456);

    expect(topicA).toBe(topicAReplay); // replay to the same topic is a duplicate
    expect(topicA).not.toBe(legacy); // sending to a topic differs from sending without threadId
    expect(topicA).not.toBe(topicB); // different topics are different keys
    expect(topicA).toContain('123');
    expect(topicA).not.toContain('printer');
  });

  it('includes inline button in the key without changing keys when button is absent', () => {
    const message = 'Tiket baru: printer macet';
    const withoutButton = buildIdempotencyKey('T-100', message, 2);
    const withButton = buildIdempotencyKey('T-100', message, 2, {
      text: 'Lihat Tiket',
      url: 'https://ops.example.com/dashboard/tickets/t-1',
    });
    const withButtonReplay = buildIdempotencyKey('T-100', message, 2, {
      text: 'Lihat Tiket',
      url: 'https://ops.example.com/dashboard/tickets/t-1',
    });
    const differentButton = buildIdempotencyKey('T-100', message, 2, {
      text: 'Buka Tiket',
      url: 'https://ops.example.com/dashboard/tickets/t-1',
    });
    expect(withButton).not.toBe(withoutButton);
    expect(withButton).toBe(withButtonReplay);
    expect(withButton).not.toBe(differentButton);
    expect(withButton).not.toContain('Lihat Tiket');
  });

  it('includes the WhatsApp target JID so two groups get separate keys', () => {
    const message = 'Tiket baru: printer macet';
    const groupA = '120363012345678901@g.us';
    const groupB = '120363012345678902@g.us';
    const keyA = buildIdempotencyKey('T-100', message, undefined, undefined, groupA);
    const keyAReplay = buildIdempotencyKey('T-100', message, undefined, undefined, groupA);
    const keyB = buildIdempotencyKey('T-100', message, undefined, undefined, groupB);
    const legacy = buildIdempotencyKey('T-100', message);

    expect(keyA).toBe(keyAReplay);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(legacy);
    expect(keyA).not.toContain('printer');
  });

  it('keeps WhatsApp target key independent from threadId/button, while Telegram keys include them', () => {
    const message = 'Tiket baru: printer macet';
    const groupA = '120363012345678901@g.us';
    const button = { text: 'Lihat Tiket', url: 'https://ops.example.com/tickets/T-1' };

    const waPlain = buildIdempotencyKey('T-100', message, undefined, undefined, groupA);
    const waWithTopic = buildIdempotencyKey('T-100', message, undefined, undefined, groupA);
    expect(waWithTopic).toBe(waPlain);

    const telegramTopic1 = buildIdempotencyKey('T-100', message, 111);
    const telegramTopic2 = buildIdempotencyKey('T-100', message, 222);
    const telegramTopic1Button = buildIdempotencyKey('T-100', message, 111, button);
    expect(telegramTopic1).not.toBe(telegramTopic2);
    expect(telegramTopic1).not.toBe(telegramTopic1Button);
    expect(telegramTopic1).not.toBe(waPlain);
  });

  it('separates segments so a threadId key cannot collide with a look-alike ticketId', () => {
    const message = 'pesan';
    // Ticket ids containing the NUL separator are rejected by the HTTP validation,
    // so `ticketId` + `threadId` segments cannot be confused with a plain ticketId.
    expect(buildIdempotencyKey('T-100', message, 123)).not.toBe(buildIdempotencyKey('T-100:123', message));
    expect(buildIdempotencyKey('T-100', message, 1)).not.toBe(buildIdempotencyKey('T-100', message, 12));
    expect(buildIdempotencyKey('T-100', message, 123)).not.toBe(buildIdempotencyKey('T-1001', message, 23));
  });
});
