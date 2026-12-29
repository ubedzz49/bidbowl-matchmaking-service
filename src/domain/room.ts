import { conflict, forbidden } from './errors.js';
import type { Room } from './types.js';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;
export const MIN_ROOM_PLAYERS = 2;
export const MAX_ROOM_PLAYERS = 8;
export const ROOM_IDLE_MS = 30 * 60 * 1000;
/** nobody polls the room while a match is on, so it must outlive the longest game */
export const ROOM_PLAYING_MS = 12 * 60 * 60 * 1000;

export function makeCode(random: (max: number) => number): string {
  return Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[random(CODE_ALPHABET.length)]).join('');
}

export function member(room: Room, userId: string) {
  const player = room.players.find((p) => p.userId === userId);
  if (!player) throw forbidden('You are not in this room.', 'NOT_IN_ROOM');
  return player;
}

export function assertHost(room: Room, userId: string): void {
  member(room, userId);
  if (room.hostId !== userId) throw forbidden('Only the host can do that.', 'NOT_HOST');
}

export function assertOpen(room: Room): void {
  if (room.status !== 'open') throw conflict('ROOM_PLAYING', 'A match is already being played in this room.');
}

/** Removes a player, handing the host role on. Returns false when the room is now empty. */
export function removePlayer(room: Room, userId: string): boolean {
  room.players = room.players.filter((p) => p.userId !== userId);
  if (!room.players.length) return false;
  if (room.hostId === userId) room.hostId = room.players[0]!.userId;
  return true;
}

export function reopen(room: Room): void {
  room.status = 'open';
  delete room.gameId;
  for (const p of room.players) p.ready = false;
}
