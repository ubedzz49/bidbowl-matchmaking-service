import { createHmac } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import { catalog, fill, setup, team } from './fakes.js';

const as = (id: string) => ({ 'x-user-id': id, 'x-user-name': encodeURIComponent(`${id} É`) });

describe('http', () => {
  it('requires a user and uses the error shape', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'GET', url: '/play/queue' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Sign in to play.' } });
    expect((await app.inject('/nope')).json().error.code).toBe('NOT_FOUND');
  });

  it('serves health and readiness', async () => {
    const { app } = setup();
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/readyz')).statusCode).toBe(200);
  });

  it('logs through the given pino instance with the caller correlation id', async () => {
    const lines: string[] = [];
    const world = setup();
    const app = buildApp({ ...world, catalog, logger: pino({}, { write: (l: string) => void lines.push(l) }) });
    await app.inject({ url: '/healthz', headers: { 'x-correlation-id': 'abc-1' } });
    expect(lines.join('')).toContain('"correlationId":"abc-1"');
  });

  it('rejects bad input with 400', async () => {
    const { app } = setup();
    const post = (url: string, payload: string) =>
      app.inject({ method: 'POST', url, payload, headers: { ...as('a'), 'content-type': 'application/json' } });
    expect((await post('/play/queue', '{oops')).statusCode).toBe(400);
    expect((await post('/play/queue', '{"team":{"name":"x","color":"red","emblem":"star"}}')).json().error.code).toBe(
      'BAD_TEAM_NAME',
    );
    expect((await post('/play/rooms', JSON.stringify({ team: team(), format: 'blitz' }))).statusCode).toBe(400);
  });

  it('runs a room through the api, accepting empty bodies', async () => {
    const { app } = setup();
    const created = await app.inject({
      method: 'POST',
      url: '/play/rooms',
      headers: as('a'),
      payload: { team: team(), format: 'classic', tournament: 'league', maxPlayers: 2 },
    });
    expect(created.statusCode).toBe(201);
    const code = created.json().code as string;
    expect(created.json().players[0].name).toBe('a É');
    const url = `/play/rooms/${code.toLowerCase()}`;
    await app.inject({ method: 'POST', url: `${url}/join`, headers: as('b'), payload: { team: team('Hawks') } });
    const ready = await app.inject({
      method: 'POST',
      url: `${url}/ready`,
      headers: { ...as('b'), 'content-type': 'application/json' },
    });
    expect(ready.json().players[1].ready).toBe(true);
    const started = await app.inject({ method: 'POST', url: `${url}/start`, headers: as('a') });
    expect(started.json().status).toBe('playing');
    const active = await app.inject({ url: '/play/active', headers: as('b') });
    expect(active.json().game.seat).toBe(1);
  });

  it('signs tickets the game service can verify', async () => {
    const world = setup();
    await fill(world, 6);
    const { ticket } = (await world.games.activeTicket('u2'))!;
    const [payload, mac] = ticket.split('.') as [string, string];
    expect(mac).toBe(createHmac('sha256', 'secret').update(payload).digest('base64url'));
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      gameId: 'game-1',
      seat: 1,
      userId: 'u2',
      exp: world.clock.now() + 3 * 3_600_000,
    });
  });
});
