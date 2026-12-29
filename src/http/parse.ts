import type { TeamCatalog } from '../application/ports.js';
import { badRequest } from '../domain/errors.js';
import { MAX_ROOM_PLAYERS, MIN_ROOM_PLAYERS } from '../domain/room.js';
import type { RoomSettings, TeamChoice } from '../domain/types.js';

const FORMATS = ['blitz', 'classic', 'marathon'] as const;
const TOURNAMENTS = ['knockout', 'league'] as const;

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw badRequest('Send a JSON object.');
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (!allowed.includes(value as T)) throw badRequest(`${field} must be one of ${allowed.join(', ')}.`);
  return value as T;
}

export function parseTeam(body: unknown, catalog: TeamCatalog): TeamChoice {
  const team = object(object(body).team);
  if (typeof team.name !== 'string') throw badRequest('Pick a team name.', 'BAD_TEAM_NAME');
  const name = catalog.validateName(team.name);
  if (!name.ok) throw badRequest(name.reason, 'BAD_TEAM_NAME');
  return {
    name: name.name,
    color: oneOf(team.color, catalog.colors, 'color'),
    emblem: oneOf(team.emblem, catalog.emblems, 'emblem'),
  };
}

function settingsFields(body: Record<string, unknown>): Partial<RoomSettings> {
  const out: Partial<RoomSettings> = {};
  if (body.format !== undefined) out.format = oneOf(body.format, FORMATS, 'format');
  if (body.tournament !== undefined) out.tournament = oneOf(body.tournament, TOURNAMENTS, 'tournament');
  if (body.maxPlayers !== undefined) {
    const n = body.maxPlayers;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_ROOM_PLAYERS || n > MAX_ROOM_PLAYERS) {
      throw badRequest(`maxPlayers must be ${MIN_ROOM_PLAYERS} to ${MAX_ROOM_PLAYERS}.`);
    }
    out.maxPlayers = n;
  }
  if (body.fillWithCpu !== undefined) {
    if (typeof body.fillWithCpu !== 'boolean') throw badRequest('fillWithCpu must be true or false.');
    out.fillWithCpu = body.fillWithCpu;
  }
  return out;
}

export const parseSettingsPatch = (body: unknown) => settingsFields(object(body));

export function parseSettings(body: unknown): RoomSettings {
  const s = settingsFields(object(body));
  if (s.format === undefined || s.tournament === undefined || s.maxPlayers === undefined) {
    throw badRequest('format, tournament and maxPlayers are required.');
  }
  return { format: s.format, tournament: s.tournament, maxPlayers: s.maxPlayers, fillWithCpu: s.fillWithCpu ?? false };
}

export function parseReady(body: unknown): boolean {
  if (body === undefined || body === null) return true;
  const { ready = true } = object(body);
  if (typeof ready !== 'boolean') throw badRequest('ready must be true or false.');
  return ready;
}

export function parseTarget(body: unknown): string {
  const { userId } = object(body);
  if (typeof userId !== 'string' || !userId) throw badRequest('userId is required.');
  return userId;
}
