import type { Redis } from 'ioredis';
import type { Log } from '../application/ports.js';

export const EVENT_STREAM = 'bidbowl:events';
export const EVENT_GROUP = 'matchmaking';
const CLAIM_IDLE_MS = 30_000;

type Entry = [id: string, fields: string[] | null];

/** Reads game results in its own consumer group, acking only after they have been applied. */
export class EventConsumer {
  private running = false;
  private loop: Promise<void> | null = null;
  private readonly redis: Redis;

  constructor(
    client: Redis,
    private readonly consumer: string,
    private readonly onGameOver: (gameId: string) => Promise<void>,
    private readonly log: Log,
    private readonly blockMs = 2_000,
  ) {
    this.redis = client.duplicate();
    this.redis.on('error', () => {});
  }

  async start(): Promise<void> {
    await this.ensureGroup();
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    this.redis.disconnect();
  }

  private async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', EVENT_STREAM, EVENT_GROUP, '0', 'MKSTREAM');
    } catch (err) {
      if (!(err as Error).message.includes('BUSYGROUP')) throw err;
    }
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        // entries left unacked by a dead or failed consumer come first
        const [, stale] = (await this.redis.xautoclaim(
          EVENT_STREAM,
          EVENT_GROUP,
          this.consumer,
          CLAIM_IDLE_MS,
          '0',
        )) as [string, Entry[]];
        await this.handle(stale);
        const fresh = (await this.redis.xreadgroup(
          'GROUP',
          EVENT_GROUP,
          this.consumer,
          'COUNT',
          20,
          'BLOCK',
          this.blockMs,
          'STREAMS',
          EVENT_STREAM,
          '>',
        )) as [string, Entry[]][] | null;
        for (const [, entries] of fresh ?? []) await this.handle(entries);
      } catch (err) {
        if (!this.running) return;
        this.log.warn({ err }, 'event consumer failed, retrying');
        await new Promise((r) => setTimeout(r, 1_000));
        await this.ensureGroup().catch(() => {});
      }
    }
  }

  private async handle(entries: Entry[]): Promise<void> {
    for (const [id, fields] of entries) {
      let gameId: unknown;
      try {
        const at = fields?.indexOf('data') ?? -1;
        const event = at >= 0 ? JSON.parse(fields![at + 1]!) : null;
        if (event?.type === 'game.finished' || event?.type === 'game.abandoned') gameId = event.gameId;
      } catch {
        this.log.warn({ id }, 'skipping unreadable event');
      }
      if (typeof gameId === 'string') await this.onGameOver(gameId);
      await this.redis.xack(EVENT_STREAM, EVENT_GROUP, id);
    }
  }
}
