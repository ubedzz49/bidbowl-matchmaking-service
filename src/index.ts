import { randomInt, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { Games } from './application/games.js';
import { QueueService } from './application/queue-service.js';
import { RoomService } from './application/room-service.js';
import { loadConfig } from './config.js';
import { buildApp } from './http/app.js';
import { engineCatalog } from './infra/catalog.js';
import { EventConsumer } from './infra/event-consumer.js';
import { HttpGameClient } from './infra/game-client.js';
import { RedisStore } from './infra/redis-store.js';

const SWEEP_MS = 1_000;

const config = loadConfig();
const log = pino({ level: config.logLevel, base: { service: 'matchmaking-service' } });
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
redis.on('error', (err) => log.warn({ err: err.message }, 'redis error'));

const clock = { now: Date.now };
const random = { int: (max: number) => randomInt(max), uuid: randomUUID };
const store = new RedisStore(redis);
const games = new Games({
  store,
  clock,
  log,
  games: new HttpGameClient(config.gameServiceUrl, config.internalToken),
  ticketSecret: config.ticketSecret,
});
const queue = new QueueService({ store, clock, random, games, catalog: engineCatalog, config: config.queue });
const rooms = new RoomService({ store, clock, random, games, catalog: engineCatalog });
const app = buildApp({ store, catalog: engineCatalog, games, queue, rooms, logger: log });

// the consumer blocks on Redis, so it needs a client that waits out reconnects
const consumer = new EventConsumer(
  new Redis(config.redisUrl, { maxRetriesPerRequest: null, lazyConnect: true }),
  `${hostname()}-${process.pid}`,
  (gameId) => games.finish(gameId),
  log,
);
await consumer.start();

let sweeping = false;
const sweeper = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await queue.sweep();
    await games.recover();
  } catch (err) {
    log.warn({ err }, 'sweep failed');
  } finally {
    sweeping = false;
  }
}, SWEEP_MS);

await app.listen({ host: '0.0.0.0', port: config.port });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  clearInterval(sweeper);
  await app.close();
  await consumer.stop();
  await store.close();
  redis.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
