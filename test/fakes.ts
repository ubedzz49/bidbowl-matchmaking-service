import { Games } from '../src/application/games.js';
import type { GameClient, Store, TeamCatalog, Tx } from '../src/application/ports.js';
import { QueueService } from '../src/application/queue-service.js';
import { RoomService } from '../src/application/room-service.js';
import type { CreateGameRequest } from '../src/domain/types.js';
import { buildApp } from '../src/http/app.js';

export class FakeClock {
  time = 1_000_000;
  now = () => this.time;
  advance(ms: number) {
    this.time += ms;
  }
}

/** In memory store with the same optimistic retry behaviour as the Redis one. */
export class MemoryStore implements Store {
  private readonly data = new Map<string, { value: string; expiresAt: number }>();
  private readonly versions = new Map<string, number>();

  constructor(private readonly clock: FakeClock) {}

  async ping() {}

  private read(key: string): string | null {
    const hit = this.data.get(key);
    return hit && hit.expiresAt > this.clock.now() ? hit.value : null;
  }

  async transact<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const seen = new Map<string, number>();
      const writes = new Map<string, { value: string; ttlMs: number } | null>();
      const result = await work({
        get: async <V>(key: string) => {
          const pending = writes.get(key);
          if (pending !== undefined) return pending ? (JSON.parse(pending.value) as V) : null;
          if (!seen.has(key)) seen.set(key, this.versions.get(key) ?? 0);
          const raw = this.read(key);
          await Promise.resolve();
          return raw === null ? null : (JSON.parse(raw) as V);
        },
        set: (key, value, ttlMs) => void writes.set(key, { value: JSON.stringify(value), ttlMs }),
        del: (key) => void writes.set(key, null),
      });
      if ([...seen].some(([k, v]) => (this.versions.get(k) ?? 0) !== v)) continue;
      for (const [key, write] of writes) {
        this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
        if (write) this.data.set(key, { value: write.value, expiresAt: this.clock.now() + write.ttlMs });
        else this.data.delete(key);
      }
      return result;
    }
    throw new Error('transaction kept conflicting');
  }
}

export class FakeGames implements GameClient {
  created: CreateGameRequest[] = [];
  statuses = new Map<string, 'live' | 'finished' | 'gone'>();
  failing = false;

  async create(request: CreateGameRequest) {
    if (this.failing) throw new Error('game service is down');
    if (!this.statuses.has(request.gameId)) this.created.push(request);
    this.statuses.set(request.gameId, 'live');
  }

  quits: string[] = [];
  async quit(gameId: string, userId: string) {
    this.quits.push(`${gameId}:${userId}`);
  }

  async status(gameId: string) {
    return this.statuses.get(gameId) ?? 'gone';
  }
}

export const catalog: TeamCatalog = {
  colors: ['red', 'blue', 'green', 'gold', 'pink', 'teal', 'navy', 'lime'],
  emblems: ['star', 'bolt', 'shield'],
  validateName: (raw) =>
    raw.trim().length >= 3 && raw.trim().length <= 20
      ? { ok: true, name: raw.trim() }
      : { ok: false, reason: 'Names are 3 to 20 characters.' },
};

export const team = (name = 'Falcons', color = 'red') => ({ name, color, emblem: 'star' });

export function setup() {
  const clock = new FakeClock();
  const store = new MemoryStore(clock);
  const client = new FakeGames();
  let ids = 0;
  let rolls = 0;
  const random = { int: (max: number) => (rolls++ * 7) % max, uuid: () => `game-${++ids}` };
  const log = { info() {}, warn() {}, error() {} };
  const games = new Games({ store, clock, log, games: client, ticketSecret: 'secret' });
  const config = { windowMs: 180_000, format: 'blitz', tournament: 'knockout' } as const;
  const queue = new QueueService({ store, clock, random, games, catalog, config });
  const rooms = new RoomService({ store, clock, random, games, catalog });
  const app = buildApp({ store, catalog, games, queue, rooms });
  return { clock, store, client, games, queue, rooms, app, random, config };
}

export type World = ReturnType<typeof setup>;

export async function fill(world: World, count: number, prefix = 'u') {
  for (let i = 1; i <= count; i++) await world.queue.join(`${prefix}${i}`, team(`Team ${i}`));
}

/** Moves time on while the given users keep polling, as clients do. */
export async function wait(world: World, ms: number, users: string[]) {
  for (let left = ms; left > 0; left -= 6_000) {
    world.clock.advance(Math.min(left, 6_000));
    for (const u of users) await world.queue.poll(u);
  }
}
