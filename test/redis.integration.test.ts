import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Games } from '../src/application/games.js';
import { QueueService } from '../src/application/queue-service.js';
import { EVENT_GROUP, EVENT_STREAM, EventConsumer } from '../src/infra/event-consumer.js';
import { RedisStore } from '../src/infra/redis-store.js';
import { FakeGames, catalog, team } from './fakes.js';

const url = process.env.TEST_REDIS_URL;
if (!url) console.warn('TEST_REDIS_URL is not set: skipping the Redis integration tests');

describe.skipIf(!url)('with real redis', () => {
  let redis: Redis;
  const stores: RedisStore[] = [];
  const client = new FakeGames();
  const log = { info() {}, warn() {}, error() {} };
  let ids = 0;

  function instance() {
    const store = new RedisStore(redis.duplicate());
    stores.push(store);
    const games = new Games({ store, games: client, clock: { now: Date.now }, log, ticketSecret: 's' });
    const queue = new QueueService({
      store,
      games,
      catalog,
      clock: { now: Date.now },
      random: { int: (n) => Math.floor(Math.random() * n), uuid: () => `it-${Date.now()}-${++ids}` },
      config: { windowMs: 180_000, format: 'blitz', tournament: 'knockout' },
    });
    return { games, queue, store };
  }

  beforeAll(() => {
    redis = new Redis(url!);
  });
  beforeEach(async () => {
    await redis.flushdb();
    client.created = [];
  });
  afterAll(async () => {
    await Promise.all(stores.map((s) => s.close()));
    await redis.quit();
  });

  it('creates exactly one game per six players across three instances', async () => {
    const instances = [instance(), instance(), instance()];
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`);
    await Promise.all(users.map((u, i) => instances[i % 3]!.queue.join(u, team(`Team ${u}`))));
    const seated = client.created.flatMap((g) => g.seats.map((s) => s.userId));
    expect(client.created).toHaveLength(2);
    expect(new Set(seated).size).toBe(12);
  });

  it('applies a game over event from the stream and acks it', async () => {
    const { games, queue } = instance();
    for (let i = 0; i < 6; i++) await queue.join(`e${i}`, team(`Team ${i}`));
    const { gameId } = (await games.activeTicket('e0'))!;
    const consumer = new EventConsumer(redis, 'c1', (id) => games.finish(id), log, 100);
    await consumer.start();
    await redis.xadd(EVENT_STREAM, '*', 'data', 'not json');
    await redis.xadd(EVENT_STREAM, '*', 'data', JSON.stringify({ type: 'game.finished', gameId }));
    await expect.poll(async () => (await queue.poll('e0')).status, { timeout: 3_000 }).toBe('none');
    await expect
      .poll(async () => ((await redis.xpending(EVENT_STREAM, EVENT_GROUP)) as [number])[0], { timeout: 3_000 })
      .toBe(0);
    await consumer.stop();
  });
});
