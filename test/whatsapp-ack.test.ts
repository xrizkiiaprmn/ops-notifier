import { EventEmitter } from 'node:events';
import { Boom } from '@hapi/boom';
import { describe, expect, it } from 'vitest';
import { createSendErrorMapper, sendTextAndAwaitServerAck, type AckWaitSocket } from '../src/whatsapp.js';

const GROUP = '120363012345678901@g.us';
const ACK_EVENT = 'CB:ack,class:message';

type SendImpl = (jid: string, content: { text: string }) => Promise<{ key: { id: string } } | undefined>;

function setup(sendImpl: SendImpl) {
  const ws = new EventEmitter();
  const calls: Array<{ jid: string; content: { text: string } }> = [];
  const waiters = new Set<() => void>();
  const sock: AckWaitSocket = {
    ws: {
      on: (event, listener) => ws.on(event, listener),
      off: (event, listener) => ws.off(event, listener),
    },
    sendMessage: (jid, content) => {
      calls.push({ jid, content });
      // The real WASocket returns a WAMessage; the fake only needs key.id.
      return sendImpl(jid, content) as ReturnType<AckWaitSocket['sendMessage']>;
    },
  };
  const closeWaiters = {
    add: (waiter: () => void) => void waiters.add(waiter),
    remove: (waiter: () => void) => void waiters.delete(waiter),
  };
  return {
    ws,
    sock,
    calls,
    closeWaiters,
    triggerClose: () => {
      for (const waiter of [...waiters]) waiter();
    },
    ackListenerCount: () => ws.listenerCount(ACK_EVENT),
    closeWaiterCount: () => waiters.size,
  };
}

function ackNode(id: string, error?: string) {
  return {
    tag: 'ack',
    attrs: { class: 'message', id, from: GROUP, ...(error !== undefined ? { error } : {}) },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('sendTextAndAwaitServerAck', () => {
  it('resolves only after the matching server ACK arrives (ignoring other ids)', async () => {
    const p = setup(async () => ({ key: { id: 'MSG-1' } }));
    const result = sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 1_000, p.closeWaiters);

    await flush();
    expect(p.calls).toEqual([{ jid: GROUP, content: { text: 'halo' } }]);
    expect(p.ackListenerCount()).toBe(1);

    p.ws.emit(ACK_EVENT, ackNode('SOME-OTHER-ID'));
    p.ws.emit(ACK_EVENT, ackNode('MSG-1'));

    await expect(result).resolves.toEqual({ messageId: 'MSG-1' });
    expect(p.ackListenerCount()).toBe(0);
    expect(p.closeWaiterCount()).toBe(0);
  });

  it('does not lose an ACK that arrives before sendMessage() resolves', async () => {
    let resolveSend: ((value: { key: { id: string } }) => void) | undefined;
    const p = setup(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    const result = sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 1_000, p.closeWaiters);

    await flush();
    p.ws.emit(ACK_EVENT, ackNode('MSG-EARLY'));
    resolveSend?.({ key: { id: 'MSG-EARLY' } });

    await expect(result).resolves.toEqual({ messageId: 'MSG-EARLY' });
  });

  it('rejects a server NACK (ACK with error) as a non-retryable send_error', async () => {
    const p = setup(async () => ({ key: { id: 'MSG-NACK' } }));
    const result = sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 1_000, p.closeWaiters);

    await flush();
    p.ws.emit(ACK_EVENT, ackNode('MSG-NACK', '463'));

    await expect(result).rejects.toMatchObject({
      name: 'WaSendError',
      code: 'send_error',
      retryable: false,
      serverCode: '463',
    });
    expect(p.ackListenerCount()).toBe(0);
  });

  it('rejects with a retryable send_timeout when no ACK arrives in time and cleans up', async () => {
    const p = setup(() => new Promise(() => {}));
    const result = sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 25, p.closeWaiters);

    await expect(result).rejects.toMatchObject({ name: 'WaSendError', code: 'send_timeout', retryable: true });
    expect(p.ackListenerCount()).toBe(0);
    expect(p.closeWaiterCount()).toBe(0);
  });

  it('rejects with whatsapp_disconnected when the connection closes before the ACK', async () => {
    const p = setup(() => new Promise(() => {}));
    const result = sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 5_000, p.closeWaiters);

    await flush();
    p.triggerClose();

    await expect(result).rejects.toMatchObject({ code: 'whatsapp_disconnected', retryable: false });
    expect(p.ackListenerCount()).toBe(0);
  });

  it('maps errors thrown by sendMessage and removes the ACK listener', async () => {
    const p = setup(async () => {
      throw new Error('WS write failed');
    });

    await expect(sendTextAndAwaitServerAck(p.sock, GROUP, 'halo', 1_000, p.closeWaiters)).rejects.toMatchObject({
      code: 'send_error',
      retryable: true,
    });
    expect(p.ackListenerCount()).toBe(0);
    expect(p.closeWaiterCount()).toBe(0);
  });
});

describe('createSendErrorMapper', () => {
  it('maps connection-level failures while connected to whatsapp_disconnected', () => {
    const map = createSendErrorMapper('connected');
    expect(map(new Boom('Connection Closed', { statusCode: 428 }))).toMatchObject({
      code: 'whatsapp_disconnected',
      retryable: false,
    });
    expect(map(new Error('boom'))).toMatchObject({ code: 'send_error', retryable: true });
  });

  it('maps any error while not connected to whatsapp_disconnected', () => {
    const map = createSendErrorMapper('connecting');
    expect(map(new Boom('forbidden', { statusCode: 403 }))).toMatchObject({
      code: 'whatsapp_disconnected',
      retryable: false,
      serverCode: '403',
    });
  });

  it('treats 4xx refusals as permanent send_error but 408 (query timeout) as retryable', () => {
    const map = createSendErrorMapper('connected');
    expect(map(new Boom('restricted', { statusCode: 463 }))).toMatchObject({
      code: 'send_error',
      retryable: false,
      serverCode: '463',
    });
    expect(map(new Boom('timed out', { statusCode: 408 }))).toMatchObject({
      code: 'send_error',
      retryable: true,
      serverCode: '408',
    });
    expect(map(new Boom('server error', { statusCode: 500 }))).toMatchObject({
      code: 'send_error',
      retryable: true,
    });
  });

  it('passes WaSendError through unchanged', () => {
    const map = createSendErrorMapper('connected');
    const err = map(new Error('plain')); // already a WaSendError
    expect(err).toMatchObject({ name: 'WaSendError', code: 'send_error' });
    expect(map(err)).toBe(err);
  });
});
