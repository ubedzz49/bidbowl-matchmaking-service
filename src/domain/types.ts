import type { Control, FormatId, TournamentKind } from '@bidbowl/engine';

export interface TeamChoice {
  name: string;
  color: string;
  emblem: string;
}

export interface Actor {
  userId: string;
  name: string;
}

export interface SeatRequest {
  userId: string | null;
  name: string;
  color: string;
  emblem: string;
  control: Control;
}

export type GameSource = 'online' | 'friends';

export interface CreateGameRequest {
  gameId: string;
  source: GameSource;
  roomCode?: string;
  format: FormatId;
  tournament: TournamentKind;
  seats: SeatRequest[];
}

export interface GameTicket {
  gameId: string;
  seat: number;
  ticket: string;
  wsPath: string;
}

export interface UserRecord {
  queued?: boolean;
  expired?: boolean;
  room?: string;
  game?: { gameId: string; seat: number };
}

export interface GameRecord {
  gameId: string;
  source: GameSource;
  roomCode?: string;
  seats: SeatRequest[];
}

export interface QueueEntry {
  userId: string;
  team: TeamChoice;
  ready: boolean;
  joinedAt: number;
  lastSeen: number;
}

export interface QueueState {
  players: QueueEntry[];
  /** set after a failed game creation so it is not retried in a tight loop */
  retryAt?: number;
}

export interface PendingGame {
  request: CreateGameRequest;
  leaseUntil: number;
  /** present for queue games, so a failed launch can put people back */
  entries?: QueueEntry[];
}

export interface RoomPlayer {
  userId: string;
  name: string;
  team: TeamChoice;
  ready: boolean;
  lastSeen: number;
}

export interface RoomSettings {
  format: FormatId;
  tournament: TournamentKind;
  maxPlayers: number;
  fillWithCpu: boolean;
}

export interface Room extends RoomSettings {
  code: string;
  status: 'open' | 'playing' | 'closed';
  hostId: string;
  players: RoomPlayer[];
  kicked: string[];
  gameId?: string;
}
