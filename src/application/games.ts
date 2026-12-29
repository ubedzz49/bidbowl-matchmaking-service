import { reopen } from '../domain/room.js';
import { signTicket } from '../domain/ticket.js';
import type { GameTicket, PendingGame } from '../domain/types.js';
import type { Clock, GameClient, Log, Store, Tx } from './ports.js';
import {
  keys,
  readGame,
  readPending,
  readQueue,
  readRoom,
  readUser,
  writeGame,
  writePending,
  writeQueue,
  writeRoom,
  writeUser,
} from './state.js';

/** longer than the game client's timeout, so a lapsed lease means the launching instance died */
export const LEASE_MS = 15_000;
export const RETRY_BACKOFF_MS = 5_000;

export interface GameDeps {
  store: Store;
  games: GameClient;
  clock: Clock;
  log: Log;
  ticketSecret: string;
}

/** Owns a game's life as matchmaking sees it: claimed, launched, live, over. */
export class Games {
  constructor(private readonly deps: GameDeps) {}

  ticket(gameId: string, seat: number, userId: string): GameTicket {
    const ticket = signTicket({ gameId, seat, userId }, this.deps.ticketSecret, this.deps.clock.now());
    return { gameId, seat, ticket, wsPath: '/api/game/ws' };
  }

  /** Records the intent to create a game; the transaction that commits this is the only one that launches it. */
  async claim(tx: Tx, pending: Omit<PendingGame, 'leaseUntil'>): Promise<PendingGame> {
    const claimed = { ...pending, leaseUntil: this.deps.clock.now() + LEASE_MS };
    const all = await readPending(tx);
    all[pending.request.gameId] = claimed;
    writePending(tx, all);
    return claimed;
  }

  async launch(pending: PendingGame): Promise<boolean> {
    const { gameId } = pending.request;
    try {
      await this.deps.games.create(pending.request);
    } catch (err) {
      this.deps.log.error({ err, gameId }, 'could not create game');
      await this.rollback(gameId);
      return false;
    }
    await this.commit(gameId);
    this.deps.log.info({ gameId, source: pending.request.source }, 'game created');
    return true;
  }

  private async take(tx: Tx, gameId: string): Promise<PendingGame | undefined> {
    const all = await readPending(tx);
    const pending = all[gameId];
    if (pending) {
      delete all[gameId];
      writePending(tx, all);
    }
    return pending;
  }

  private commit(gameId: string): Promise<void> {
    return this.deps.store.transact(async (tx) => {
      const pending = await this.take(tx, gameId);
      if (!pending) return;
      const { source, roomCode, seats } = pending.request;
      writeGame(tx, { gameId, source, roomCode, seats });
      for (const [seat, s] of seats.entries()) {
        if (!s.userId) continue;
        const user = await readUser(tx, s.userId);
        delete user.queued;
        delete user.expired;
        writeUser(tx, s.userId, { ...user, game: { gameId, seat } });
      }
    });
  }

  private rollback(gameId: string): Promise<void> {
    return this.deps.store.transact(async (tx) => {
      const pending = await this.take(tx, gameId);
      if (!pending) return;
      if (pending.entries) {
        const now = this.deps.clock.now();
        const queue = await readQueue(tx);
        const present = new Set(queue.players.map((p) => p.userId));
        const back = pending.entries.filter((e) => !present.has(e.userId)).map((e) => ({ ...e, lastSeen: now }));
        writeQueue(tx, { players: [...back, ...queue.players], retryAt: now + RETRY_BACKOFF_MS });
      }
      const code = pending.request.roomCode;
      const room = code ? await readRoom(tx, code) : null;
      if (room && room.gameId === gameId) {
        reopen(room);
        writeRoom(tx, room);
      }
    });
  }

  /** Re-runs launches whose owner stopped half way. Creation is idempotent on gameId. */
  async recover(): Promise<void> {
    const lapsed = await this.deps.store.transact(async (tx) => {
      const now = this.deps.clock.now();
      const all = await readPending(tx);
      const due = Object.values(all).filter((p) => p.leaseUntil <= now);
      if (due.length) {
        for (const p of due) p.leaseUntil = now + LEASE_MS;
        writePending(tx, all);
      }
      return due;
    });
    for (const pending of lapsed) await this.launch(pending);
  }

  /** Frees everyone who was in the game and reopens its room. Safe to call more than once. */
  finish(gameId: string): Promise<void> {
    return this.deps.store.transact(async (tx) => {
      const game = await readGame(tx, gameId);
      if (!game) return;
      for (const s of game.seats) {
        if (!s.userId) continue;
        const user = (await tx.get<{ game?: { gameId: string } }>(keys.user(s.userId))) ?? {};
        if (user.game?.gameId !== gameId) continue;
        const current = await readUser(tx, s.userId);
        delete current.game;
        writeUser(tx, s.userId, current);
      }
      const room = game.roomCode ? await readRoom(tx, game.roomCode) : null;
      if (room && room.gameId === gameId) {
        reopen(room);
        writeRoom(tx, room);
      }
      tx.del(keys.game(gameId));
    });
  }

  /** Covers a lost or late event: asks the game service whether the user's game is still on. */
  async reconcile(userId: string): Promise<void> {
    const user = await this.deps.store.transact((tx) => readUser(tx, userId));
    if (!user.game) return;
    try {
      if ((await this.deps.games.status(user.game.gameId)) !== 'live') await this.finish(user.game.gameId);
    } catch (err) {
      this.deps.log.warn({ err, gameId: user.game.gameId }, 'could not check game status');
    }
  }

  /** The user gives up their live game for good; the computer finishes it for them. Returns the room they were in. */
  async quit(userId: string): Promise<string | undefined> {
    const left = await this.deps.store.transact(async (tx) => {
      const user = await readUser(tx, userId);
      if (!user.game) return undefined;
      const { gameId } = user.game;
      delete user.game;
      writeUser(tx, userId, user);
      return { gameId, room: user.room };
    });
    if (!left) return undefined;
    try {
      await this.deps.games.quit(left.gameId, userId);
    } catch (err) {
      // the seat then goes to the computer when the connection drops
      this.deps.log.warn({ err, gameId: left.gameId }, 'could not tell the game about a quitter');
    }
    return left.room;
  }

  /** What a reopened app needs to get back in: the match, and the room it belongs to. */
  async active(userId: string): Promise<{ game: GameTicket | null; roomCode?: string }> {
    const game = await this.activeTicket(userId);
    if (!game) return { game };
    const { room } = await this.deps.store.transact((tx) => readUser(tx, userId));
    return { game, roomCode: room };
  }

  async activeTicket(userId: string): Promise<GameTicket | null> {
    await this.reconcile(userId);
    const user = await this.deps.store.transact((tx) => readUser(tx, userId));
    return user.game ? this.ticket(user.game.gameId, user.game.seat, userId) : null;
  }
}
