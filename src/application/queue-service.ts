import { conflict } from '../domain/errors.js';
import { EXPIRED_MESSAGE, QUEUE_MAX, QUEUE_MIN, evaluateQueue, windowEndsAt } from '../domain/queue.js';
import { buildSeats } from '../domain/seats.js';
import type { GameTicket, PendingGame, QueueEntry, QueueState, SeatRequest, TeamChoice } from '../domain/types.js';
import type { FormatId, TournamentKind } from '@bidbowl/engine';
import type { Games } from './games.js';
import { freeUser } from './moving.js';
import type { Clock, Random, Store, TeamCatalog, Tx } from './ports.js';
import { readGame, readPending, readQueue, readUser, writeQueue, writeUser } from './state.js';

export interface QueueConfig {
  windowMs: number;
  format: FormatId;
  tournament: TournamentKind;
}

export interface QueueTicket {
  status: 'waiting' | 'matched' | 'expired' | 'none';
  players: { name: string; color: string; emblem: string; ready: boolean; you: boolean }[];
  needed: number;
  max: number;
  startsAt: number;
  game?: GameTicket;
  message?: string;
}

interface Deps {
  store: Store;
  clock: Clock;
  random: Random;
  catalog: TeamCatalog;
  games: Games;
  config: QueueConfig;
}

export class QueueService {
  constructor(private readonly deps: Deps) {}

  async join(userId: string, team: TeamChoice): Promise<QueueTicket> {
    await this.deps.games.reconcile(userId);
    await this.run(async (tx, queue, now) => {
      let user = await readUser(tx, userId);
      if (user.room) user = await freeUser(tx, userId);
      // a queue game is handed back as a match; a friends game has to be finished or given up first
      if (user.game && (await readGame(tx, user.game.gameId))?.source !== 'online') {
        throw conflict('IN_GAME', 'You already have a match in progress.');
      }
      if (user.game || user.queued) {
        const entry = queue.players.find((p) => p.userId === userId);
        if (entry) entry.lastSeen = now;
        // a queued flag with no entry and no pending launch is stale and falls through to a fresh join
        if (user.game || entry || (await this.pendingFor(tx, userId))) return queue;
      }
      queue.players.push({ userId, team, ready: false, joinedAt: now, lastSeen: now });
      delete user.expired;
      writeUser(tx, userId, { ...user, queued: true });
      return queue;
    });
    return this.ticket(userId);
  }

  /** Polling is also the heartbeat. */
  async poll(userId: string): Promise<QueueTicket> {
    await this.run(async (_tx, queue, now) => {
      const entry = queue.players.find((p) => p.userId === userId);
      if (entry) entry.lastSeen = now;
      return queue;
    });
    return this.ticket(userId);
  }

  async ready(userId: string): Promise<QueueTicket> {
    await this.run(async (tx, queue, now) => {
      const entry = queue.players.find((p) => p.userId === userId);
      if (!entry) {
        const user = await readUser(tx, userId);
        if (user.game || (await this.pendingFor(tx, userId))) return queue;
        throw conflict('NOT_QUEUED', 'You are not in the queue.');
      }
      entry.ready = true;
      entry.lastSeen = now;
      return queue;
    });
    return this.ticket(userId);
  }

  async leave(userId: string): Promise<QueueTicket> {
    await this.run(async (tx, queue) => {
      if (await this.pendingFor(tx, userId)) {
        if (!queue.players.some((p) => p.userId === userId)) {
          throw conflict('MATCH_STARTING', 'Your match is already starting.');
        }
      }
      const user = await readUser(tx, userId);
      queue.players = queue.players.filter((p) => p.userId !== userId);
      delete user.queued;
      delete user.expired;
      writeUser(tx, userId, user);
      return queue;
    });
    return this.ticket(userId);
  }

  /** Applies time based rules; run by the sweeper so a window closes even if nobody calls. */
  async sweep(): Promise<void> {
    await this.run(async (_tx, queue) => queue);
  }

  private async pendingFor(tx: Tx, userId: string): Promise<PendingGame | undefined> {
    return Object.values(await readPending(tx)).find((p) => p.entries?.some((e) => e.userId === userId));
  }

  /**
   * One atomic queue step: settle what is already due, apply the change, settle again.
   * Games claimed here are launched once the transaction has committed.
   */
  private async run(change: (tx: Tx, queue: QueueState, now: number) => Promise<QueueState>): Promise<void> {
    const claimed = await this.deps.store.transact(async (tx) => {
      const now = this.deps.clock.now();
      const before = await readQueue(tx);
      const snapshot = JSON.stringify(before);
      const launches: PendingGame[] = [];
      let queue = await this.settle(tx, before, now, launches);
      queue = await this.settle(tx, await change(tx, queue, now), now, launches);
      if (JSON.stringify(queue) !== snapshot) writeQueue(tx, queue);
      return launches;
    });
    for (const pending of claimed) await this.deps.games.launch(pending);
  }

  private async settle(tx: Tx, queue: QueueState, now: number, launches: PendingGame[]): Promise<QueueState> {
    const verdict = evaluateQueue(queue, now, this.deps.config.windowMs);
    for (const gone of [...verdict.dropped, ...verdict.expired]) {
      const user = await readUser(tx, gone.userId);
      delete user.queued;
      if (verdict.expired.includes(gone)) user.expired = true;
      writeUser(tx, gone.userId, user);
    }
    if (verdict.starting.length) launches.push(await this.claimGame(tx, verdict.starting));
    return verdict.state;
  }

  private claimGame(tx: Tx, entries: QueueEntry[]): Promise<PendingGame> {
    const { format, tournament } = this.deps.config;
    return this.deps.games.claim(tx, {
      entries,
      request: {
        gameId: this.deps.random.uuid(),
        source: 'online',
        format,
        tournament,
        seats: buildSeats(entries, this.deps.catalog),
      },
    });
  }

  private async ticket(userId: string): Promise<QueueTicket> {
    return this.deps.store.transact(async (tx) => {
      const user = await readUser(tx, userId);
      const base: QueueTicket = { status: 'none', players: [], needed: QUEUE_MIN, max: QUEUE_MAX, startsAt: 0 };
      const view = (seats: (SeatRequest | (TeamChoice & { userId: string }))[], ready: (i: number) => boolean) =>
        seats.map((s, i) => ({
          name: s.name,
          color: s.color,
          emblem: s.emblem,
          ready: ready(i),
          you: s.userId === userId,
        }));

      if (user.game) {
        const game = await readGame(tx, user.game.gameId);
        // room games are reported by the room, not the queue
        if (!game || game.source !== 'online') return base;
        return {
          ...base,
          status: 'matched',
          players: view(game.seats, () => true),
          game: this.deps.games.ticket(game.gameId, user.game.seat, userId),
        };
      }
      if (user.queued) {
        const queue = await readQueue(tx);
        const waiting = queue.players.some((p) => p.userId === userId);
        const entries = waiting ? queue.players.slice(0, QUEUE_MAX) : (await this.pendingFor(tx, userId))?.entries;
        if (entries) {
          // someone beyond the first six (possible after a failed launch) still sees themselves
          const own = queue.players.find((p) => p.userId === userId);
          if (own && !entries.includes(own)) entries[entries.length - 1] = own;
          return {
            ...base,
            status: 'waiting',
            players: view(
              entries.map((e) => ({ ...e.team, userId: e.userId })),
              (i) => entries[i]!.ready,
            ),
            startsAt: windowEndsAt(entries, this.deps.config.windowMs),
          };
        }
      }
      if (user.expired) return { ...base, status: 'expired', message: EXPIRED_MESSAGE };
      return base;
    });
  }
}
