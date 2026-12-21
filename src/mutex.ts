interface Waiter {
  resolve: (release: (() => void) | null) => void;
  timer?: NodeJS.Timeout;
}

/**
 * Small FIFO async mutex. Waiters can give up after a timeout, which is how a
 * /send request that has been queued too long fails with send_timeout instead
 * of hanging past its budget.
 */
export class Mutex {
  private locked = false;
  private readonly waiters: Waiter[] = [];

  get isLocked(): boolean {
    return this.locked;
  }

  /**
   * Resolves with a release function once the lock is held, or with null if
   * `timeoutMs` elapses first. Omit `timeoutMs` to wait indefinitely.
   */
  acquire(timeoutMs?: number): Promise<(() => void) | null> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(this.makeRelease());
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return Promise.resolve(null);
    }

    return new Promise<(() => void) | null>((resolve) => {
      const waiter: Waiter = { resolve };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) this.waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    if (!release) throw new Error('Mutex.acquire() without a timeout must not return null');
    try {
      return await task();
    } finally {
      release();
    }
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        // Hand the lock straight to the next waiter (keeps FIFO order and avoids a race).
        next.resolve(this.makeRelease());
      } else {
        this.locked = false;
      }
    };
  }
}
