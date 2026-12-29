import type { GameRecord, PendingGame, QueueState, Room, UserRecord } from '../domain/types.js';
import { ROOM_IDLE_MS, ROOM_PLAYING_MS } from '../domain/room.js';
import type { Tx } from './ports.js';

const USER_TTL = 24 * 60 * 60 * 1000;
const GAME_TTL = 12 * 60 * 60 * 1000;
const PREFIX = 'bidbowl:mm:';

export const keys = {
  queue: `${PREFIX}queue`,
  pending: `${PREFIX}pending`,
  user: (id: string) => `${PREFIX}user:${id}`,
  room: (code: string) => `${PREFIX}room:${code}`,
  game: (id: string) => `${PREFIX}game:${id}`,
};

export const readQueue = async (tx: Tx): Promise<QueueState> => (await tx.get<QueueState>(keys.queue)) ?? { players: [] };
export const writeQueue = (tx: Tx, q: QueueState) => tx.set(keys.queue, q, USER_TTL);

export const readPending = async (tx: Tx) => (await tx.get<Record<string, PendingGame>>(keys.pending)) ?? {};
export const writePending = (tx: Tx, p: Record<string, PendingGame>) => tx.set(keys.pending, p, USER_TTL);

export const readRoom = (tx: Tx, code: string) => tx.get<Room>(keys.room(code));
export const writeRoom = (tx: Tx, room: Room) =>
  tx.set(keys.room(room.code), room, room.status === 'playing' ? ROOM_PLAYING_MS : ROOM_IDLE_MS);

export const readGame = (tx: Tx, id: string) => tx.get<GameRecord>(keys.game(id));
export const writeGame = (tx: Tx, game: GameRecord) => tx.set(keys.game(game.gameId), game, GAME_TTL);

export function writeUser(tx: Tx, userId: string, user: UserRecord): void {
  if (user.queued || user.expired || user.room || user.game) tx.set(keys.user(userId), user, USER_TTL);
  else tx.del(keys.user(userId));
}

/** The user's whereabouts, with references to things that have since expired removed. */
export async function readUser(tx: Tx, userId: string): Promise<UserRecord> {
  const user = (await tx.get<UserRecord>(keys.user(userId))) ?? {};
  if (user.room) {
    const room = await readRoom(tx, user.room);
    if (!room?.players.some((p) => p.userId === userId)) delete user.room;
  }
  if (user.game && !(await readGame(tx, user.game.gameId))) delete user.game;
  return user;
}
