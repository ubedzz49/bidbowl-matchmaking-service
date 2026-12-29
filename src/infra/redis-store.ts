import type { Redis } from 'ioredis';
import type { Store, Tx } from '../application/ports.js';

const MAX_ATTEMPTS = 60;

type Write = { value: string; ttlMs: number } | null;

/** Optimistic transactions with WATCH/MULTI. WATCH is per connection, so each transaction borrows its own. */
export class RedisStore implements Store {
  private readonly idle: Redis[] = [];
  private readonly all: Redis[] = [];
  private readonly waiting: ((c: Redis) => void)[] = [];

  constructor(
    private readonly client: Redis,
    private readonly poolSize = 8,
  ) {}

  async ping(): Promise<void> {
    await this.client.ping();
  }

  async transact<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const conn = await this.acquire();
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const writes = new Map<string, Write>();
        const tx: Tx = {
          get: async <V>(key: string) => {
            const pending = writes.get(key);
            if (pending !== undefined) return pending ? (JSON.parse(pending.value) as V) : null;
            await conn.watch(key);
            const raw = await conn.get(key);
            return raw === null ? null : (JSON.parse(raw) as V);
          },
          set: (key, value, ttlMs) => void writes.set(key, { value: JSON.stringify(value), ttlMs }),
          del: (key) => void writes.set(key, null),
        };
        let result: T;
        try {
          result = await work(tx);
        } catch (err) {
          await conn.unwatch();
          throw err;
        }
        const multi = conn.multi();
        // EXEC also validates the watched keys of a read only transaction
        multi.ping();
        for (const [key, write] of writes) {
          if (write) multi.set(key, write.value, 'PX', write.ttlMs);
          else multi.del(key);
        }
        if ((await multi.exec()) !== null) return result;
        await new Promise((r) => setTimeout(r, Math.random() * Math.min(2 * (attempt + 1), 25)));
      }
      throw new Error('redis transaction kept conflicting');
    } finally {
      this.release(conn);
    }
  }

  async close(): Promise<void> {
    await Promise.all(this.all.map((c) => c.quit().catch(() => c.disconnect())));
  }

  private acquire(): Promise<Redis> {
    const free = this.idle.pop();
    if (free) return Promise.resolve(free);
    if (this.all.length < this.poolSize) {
      const conn = this.client.duplicate();
      conn.on('error', () => {});
      this.all.push(conn);
      return Promise.resolve(conn);
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(conn: Redis): void {
    const next = this.waiting.shift();
    if (next) next(conn);
    else this.idle.push(conn);
  }
}
