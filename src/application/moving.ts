import { conflict } from '../domain/errors.js';
import { removePlayer } from '../domain/room.js';
import type { Room, UserRecord } from '../domain/types.js';
import type { Tx } from './ports.js';
import { keys, readPending, readQueue, readRoom, readUser, writeQueue, writeRoom, writeUser } from './state.js';

export async function removeFromRoom(tx: Tx, room: Room, userId: string): Promise<void> {
  const user = await readUser(tx, userId);
  delete user.room;
  writeUser(tx, userId, user);
  if (removePlayer(room, userId)) writeRoom(tx, room);
  else tx.del(keys.room(room.code));
}

/**
 * A user is in one place at a time, and the latest choice wins: starting something new takes them out of
 * a waiting room or the queue, so a refreshed page is never stuck. Only a match under way holds them.
 */
export async function freeUser(tx: Tx, userId: string): Promise<UserRecord> {
  const user = await readUser(tx, userId);
  if (user.game) throw conflict('IN_GAME', 'You already have a match in progress.');
  if (user.queued) {
    if (Object.values(await readPending(tx)).some((p) => p.entries?.some((e) => e.userId === userId))) {
      throw conflict('MATCH_STARTING', 'Your match is already starting.');
    }
    const queue = await readQueue(tx);
    writeQueue(tx, { ...queue, players: queue.players.filter((p) => p.userId !== userId) });
    delete user.queued;
  }
  if (user.room) {
    const room = await readRoom(tx, user.room);
    if (room?.status === 'playing') throw conflict('IN_GAME', 'You already have a match in progress.');
    if (room) await removeFromRoom(tx, room, userId);
    delete user.room;
  }
  delete user.expired;
  return user;
}
