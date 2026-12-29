import { beforeEach, describe, expect, it } from 'vitest';
import { RETRY_BACKOFF_MS } from '../src/application/games.js';
import { EXPIRED_MESSAGE } from '../src/domain/queue.js';
import { fill, setup, team, wait, type World } from './fakes.js';

const users = (n: number) => Array.from({ length: n }, (_, i) => `u${i + 1}`);

describe('queue', () => {
  let w: World;
  beforeEach(() => {
    w = setup();
  });

  it('opens a 180s window from the first player and is idempotent', async () => {
    const opened = w.clock.now();
    const first = await w.queue.join('u1', team());
    w.clock.advance(5_000);
    const again = await w.queue.join('u1', team());
    expect(first).toMatchObject({ status: 'waiting', needed: 4, max: 6, startsAt: opened + 180_000 });
    expect(again.players).toHaveLength(1);
    expect(again.startsAt).toBe(first.startsAt);
  });

  it('starts at once with six players', async () => {
    await fill(w, 6);
    expect(w.client.created).toHaveLength(1);
    expect(w.client.created[0]).toMatchObject({ source: 'online', format: 'blitz' });
    const ticket = await w.queue.poll('u3');
    expect(ticket).toMatchObject({ status: 'matched', game: { gameId: 'game-1', seat: 2, wsPath: '/api/game/ws' } });
    expect(ticket.players.filter((p) => p.you)).toHaveLength(1);
  });

  it('starts early only when four or more are all ready', async () => {
    await fill(w, 4);
    for (const u of users(3)) await w.queue.ready(u);
    expect(w.client.created).toHaveLength(0);
    const last = await w.queue.ready('u4');
    expect(last.status).toBe('matched');
  });

  it('does not start three ready players early', async () => {
    await fill(w, 3);
    for (const u of users(3)) await w.queue.ready(u);
    expect(w.client.created).toHaveLength(0);
  });

  it('starts when the window ends with four', async () => {
    await fill(w, 4);
    await wait(w, 180_000, users(4));
    expect(w.client.created).toHaveLength(1);
    expect(w.client.created[0]!.seats).toHaveLength(4);
  });

  it('expires with fewer than four and keeps saying so until the player leaves or requeues', async () => {
    await fill(w, 3);
    await wait(w, 180_000, users(3));
    for (const u of users(3)) {
      expect(await w.queue.poll(u)).toMatchObject({ status: 'expired', message: EXPIRED_MESSAGE });
    }
    expect((await w.queue.leave('u1')).status).toBe('none');
    expect((await w.queue.join('u2', team())).status).toBe('waiting');
    expect((await w.queue.poll('u3')).status).toBe('expired');
  });

  it('drops a player who stops polling for 12s', async () => {
    await fill(w, 2);
    await wait(w, 18_000, ['u1']);
    expect((await w.queue.poll('u1')).players).toHaveLength(1);
    expect((await w.queue.poll('u2')).status).toBe('none');
  });

  it('keeps the oldest remaining join time when the first player leaves', async () => {
    await w.queue.join('u1', team());
    w.clock.advance(10_000);
    const second = w.clock.now();
    await w.queue.join('u2', team('Hawks'));
    await w.queue.leave('u1');
    expect((await w.queue.poll('u2')).startsAt).toBe(second + 180_000);
  });

  it('closes a window from the sweeper', async () => {
    await fill(w, 2);
    await wait(w, 174_000, users(2));
    w.clock.advance(6_000);
    await w.queue.sweep();
    expect((await w.queue.poll('u1')).status).toBe('expired');
  });

  it('puts players back when the game cannot be created, then retries', async () => {
    w.client.failing = true;
    await fill(w, 6);
    const ticket = await w.queue.poll('u1');
    expect(ticket.status).toBe('waiting');
    expect(ticket.players).toHaveLength(6);
    w.client.failing = false;
    w.clock.advance(RETRY_BACKOFF_MS);
    await w.queue.sweep();
    expect((await w.queue.poll('u1')).status).toBe('matched');
    expect(w.client.created).toHaveLength(1);
  });

  it('creates one game when several instances see the window at once', async () => {
    await fill(w, 4);
    await wait(w, 174_000, users(4));
    w.clock.advance(6_000);
    await Promise.all([...users(4).map((u) => w.queue.poll(u)), w.queue.sweep(), w.queue.sweep()]);
    expect(w.client.created).toHaveLength(1);
  });

  it('never loses or double seats anyone when many join at once', async () => {
    await Promise.all(users(13).map((u) => w.queue.join(u, team(`Team ${u}`))));
    const seated = w.client.created.flatMap((g) => g.seats.map((s) => s.userId));
    expect(seated).toHaveLength(12);
    expect(new Set(seated).size).toBe(12);
  });

  it('recovers a launch abandoned by a crashed instance', async () => {
    await fill(w, 3);
    const create = w.client.create.bind(w.client);
    w.client.create = () => new Promise<void>(() => {});
    void w.queue.join('u4', team('Four'));
    void w.queue.ready('u1');
    void w.queue.ready('u2');
    void w.queue.ready('u3');
    await new Promise((r) => setTimeout(r, 10));
    void w.queue.ready('u4');
    await new Promise((r) => setTimeout(r, 10));
    expect((await w.queue.poll('u1')).status).toBe('waiting');
    await expect(w.queue.leave('u1')).rejects.toMatchObject({ code: 'MATCH_STARTING' });
    w.client.create = create;
    w.clock.advance(16_000);
    await w.games.recover();
    expect((await w.queue.poll('u1')).status).toBe('matched');
  });

  it('gives duplicate names a suffix and duplicate colours a free one', async () => {
    for (const u of users(6)) await w.queue.join(u, team(u === 'u2' ? 'falcons' : 'Falcons', 'red'));
    const seats = w.client.created[0]!.seats;
    expect(seats.map((s) => s.name)).toEqual(['Falcons', 'falcons 2', 'Falcons 3', 'Falcons 4', 'Falcons 5', 'Falcons 6']);
    expect(new Set(seats.map((s) => s.color)).size).toBe(6);
  });

  it('frees a player whose game ended even if the event was lost', async () => {
    await fill(w, 6);
    w.client.statuses.set('game-1', 'gone');
    expect((await w.queue.join('u1', team())).status).toBe('waiting');
  });

  it('clears the active game on the game over event', async () => {
    await fill(w, 6);
    expect(await w.games.activeTicket('u1')).toMatchObject({ gameId: 'game-1', seat: 0 });
    await w.games.finish('game-1');
    await w.games.finish('game-1');
    expect(await w.games.activeTicket('u1')).toBeNull();
    expect((await w.queue.poll('u1')).status).toBe('none');
  });
});
