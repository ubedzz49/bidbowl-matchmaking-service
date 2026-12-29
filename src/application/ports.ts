import type { CreateGameRequest } from '../domain/types.js';
import type { Palette } from '../domain/seats.js';

export interface Tx {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlMs: number): void;
  del(key: string): void;
}

export interface Store {
  /**
   * Runs `work` against a consistent view and applies its writes atomically. `work` is run again
   * when another writer touched a key it read, so it must have no side effects of its own.
   */
  transact<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  ping(): Promise<void>;
}

export interface GameClient {
  create(request: CreateGameRequest): Promise<void>;
  /** the user gives the game up; unknown games are ignored */
  quit(gameId: string, userId: string): Promise<void>;
  status(gameId: string): Promise<'live' | 'finished' | 'gone'>;
}

export interface Clock {
  now(): number;
}

export interface Random {
  int(max: number): number;
  uuid(): string;
}

export interface TeamCatalog extends Palette {
  validateName(raw: string): { ok: true; name: string } | { ok: false; reason: string };
}

export interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}
