import type { QueueEntry, QueueState } from './types.js';

export const QUEUE_MIN = 4;
export const QUEUE_MAX = 6;
export const HEARTBEAT_MS = 12_000;
export const EXPIRED_MESSAGE = 'Not enough players online right now. Play against the computer or invite your friends.';

export const isAlive = (lastSeen: number, now: number) => now - lastSeen <= HEARTBEAT_MS;

export function windowEndsAt(players: QueueEntry[], windowMs: number): number {
  return players.length ? Math.min(...players.map((p) => p.joinedAt)) + windowMs : 0;
}

export interface QueueVerdict {
  state: QueueState;
  dropped: QueueEntry[];
  expired: QueueEntry[];
  starting: QueueEntry[];
}

export function evaluateQueue(input: QueueState, now: number, windowMs: number): QueueVerdict {
  const alive = input.players.filter((p) => isAlive(p.lastSeen, now)).sort((a, b) => a.joinedAt - b.joinedAt);
  const dropped = input.players.filter((p) => !isAlive(p.lastSeen, now));
  const verdict: QueueVerdict = { state: { ...input, players: alive }, dropped, expired: [], starting: [] };
  if (!alive.length || (input.retryAt !== undefined && now < input.retryAt)) return verdict;

  const windowOver = now >= windowEndsAt(alive, windowMs);
  const allReady = alive.every((p) => p.ready);
  if (alive.length >= QUEUE_MAX || (alive.length >= QUEUE_MIN && (allReady || windowOver))) {
    verdict.starting = alive.slice(0, QUEUE_MAX);
    verdict.state = { players: alive.slice(QUEUE_MAX) };
  } else if (windowOver) {
    verdict.expired = alive;
    verdict.state = { players: [] };
  }
  return verdict;
}
