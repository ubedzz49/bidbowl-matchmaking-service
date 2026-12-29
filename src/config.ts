import type { FormatId, TournamentKind } from '@bidbowl/engine';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    port: positive(env, 'PORT', 4001),
    logLevel: env.LOG_LEVEL || 'info',
    redisUrl: required(env, 'REDIS_URL'),
    ticketSecret: required(env, 'TICKET_SECRET'),
    internalToken: required(env, 'INTERNAL_TOKEN'),
    gameServiceUrl: required(env, 'GAME_SERVICE_URL'),
    queue: {
      windowMs: positive(env, 'QUEUE_WINDOW_MS', 180_000),
      format: (env.QUEUE_FORMAT || 'blitz') as FormatId,
      tournament: (env.QUEUE_TOURNAMENT || 'knockout') as TournamentKind,
    },
  };
}
