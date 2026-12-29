import { beforeEach, describe, expect, it } from 'vitest';
import { setup, team, type World } from './fakes.js';

const actor = (id: string) => ({ userId: id, name: id.toUpperCase() });
const settings = { format: 'blitz', tournament: 'knockout', maxPlayers: 4, fillWithCpu: true } as const;

describe('rooms', () => {
  let w: World;
  let code: string;
  beforeEach(async () => {
    w = setup();
    code = (await w.rooms.create(actor('host'), team(), { ...settings })).code;
    await w.rooms.join(actor('guest'), code, team('Falcons'));
  });

  it('has a six character code from the unambiguous alphabet', () => {
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
  });

  it('keeps a user in one place: the latest choice wins', async () => {
    await w.queue.join('guest', team());
    expect((await w.rooms.get('host', code)).players.map((p) => p.userId)).toEqual(['host']);
    await w.rooms.join(actor('guest'), code, team());
    expect((await w.queue.poll('guest')).status).toBe('none');
    const other = await w.rooms.create(actor('guest'), team(), { ...settings });
    expect(other.code).not.toBe(code);
    expect((await w.rooms.get('host', code)).players).toHaveLength(1);
  });

  it('stays in the old room when the new one cannot be joined', async () => {
    const full = (await w.rooms.create(actor('x'), team(), { ...settings, maxPlayers: 2 })).code;
    await w.rooms.join(actor('y'), full, team());
    await expect(w.rooms.join(actor('guest'), full, team())).rejects.toMatchObject({ code: 'ROOM_FULL' });
    expect((await w.rooms.get('host', code)).players).toHaveLength(2);
  });

  it('hands the host role on when the host leaves and deletes an empty room', async () => {
    await w.rooms.leave('host', code);
    expect(await w.rooms.get('guest', code)).toMatchObject({ hostId: 'guest' });
    await w.rooms.leave('guest', code);
    await expect(w.rooms.get('guest', code)).rejects.toMatchObject({ code: 'ROOM_NOT_FOUND' });
  });

  it('lets only the host kick, start and change settings', async () => {
    await expect(w.rooms.kick('guest', code, 'host')).rejects.toMatchObject({ code: 'NOT_HOST' });
    await expect(w.rooms.start('guest', code)).rejects.toMatchObject({ code: 'NOT_HOST' });
    await expect(w.rooms.settings('guest', code, { maxPlayers: 8 })).rejects.toMatchObject({ code: 'NOT_HOST' });
    expect((await w.rooms.kick('host', code, 'guest')).players).toHaveLength(1);
    await expect(w.rooms.join(actor('guest'), code, team())).rejects.toMatchObject({ code: 'KICKED' });
    await w.queue.join('guest', team());
  });

  it('enforces the size limit', async () => {
    await w.rooms.join(actor('c'), code, team());
    await expect(w.rooms.settings('host', code, { maxPlayers: 2 })).rejects.toMatchObject({ code: 'TOO_MANY_PLAYERS' });
    await w.rooms.join(actor('d'), code, team());
    await expect(w.rooms.join(actor('e'), code, team())).rejects.toMatchObject({ code: 'ROOM_FULL' });
  });

  it('needs two humans to start', async () => {
    await w.rooms.leave('guest', code);
    await expect(w.rooms.start('host', code)).rejects.toMatchObject({ code: 'NOT_ENOUGH_PLAYERS' });
  });

  it('starts with computer teams filling the room and hands each member their own ticket', async () => {
    const view = await w.rooms.start('host', code);
    expect(view).toMatchObject({ status: 'playing', game: { seat: 0 } });
    expect((await w.rooms.get('guest', code)).game).toMatchObject({ seat: 1 });
    expect((await w.rooms.get('stranger', code)).game).toBeUndefined();
    const { seats } = w.client.created[0]!;
    expect(seats.map((s) => s.control)).toEqual(['human', 'human', 'cpu', 'cpu']);
    expect(seats[1]!.name).toBe('Falcons 2');
    expect(new Set(seats.map((s) => s.color)).size).toBe(4);
    expect((await w.queue.poll('host')).status).toBe('none');
  });

  it('reopens when the game cannot be created', async () => {
    w.client.failing = true;
    await expect(w.rooms.start('host', code)).rejects.toMatchObject({ code: 'GAME_UNAVAILABLE' });
    expect((await w.rooms.get('host', code)).status).toBe('open');
  });

  it('goes back to open for a rematch with the same people', async () => {
    await w.rooms.start('host', code);
    await expect(w.rooms.rematch('guest', code)).rejects.toMatchObject({ code: 'GAME_IN_PROGRESS' });
    w.client.statuses.set('game-1', 'finished');
    const view = await w.rooms.rematch('guest', code);
    expect(view.status).toBe('open');
    expect(view.players.map((p) => p.userId)).toEqual(['host', 'guest']);
    expect(await w.games.activeTicket('host')).toBeNull();
  });

  it('lets a player quit a live game and play something else', async () => {
    await w.rooms.start('host', code);
    await expect(w.queue.join('guest', team())).rejects.toMatchObject({ code: 'IN_GAME' });
    expect(await w.games.quit('guest')).toBe(code);
    await w.rooms.leave('guest', code);
    expect(await w.games.activeTicket('guest')).toBeNull();
    expect((await w.queue.join('guest', team())).status).toBe('waiting');
    expect(await w.games.activeTicket('host')).toMatchObject({ seat: 0 });
  });

  it('leaving the room during the match gives the match up too', async () => {
    await w.rooms.start('host', code);
    await w.rooms.leave('guest', code);
    expect(w.client.quits).toEqual(['game-1:guest']);
    expect((await w.queue.join('guest', team())).status).toBe('waiting');
  });

  it('does not start with someone who has gone away', async () => {
    w.clock.advance(13_000);
    await w.rooms.get('host', code);
    await expect(w.rooms.start('host', code)).rejects.toMatchObject({ code: 'PLAYERS_AWAY' });
    await w.rooms.get('guest', code);
    expect((await w.rooms.start('host', code)).status).toBe('playing');
  });

  it('marks players who stop polling as offline', async () => {
    w.clock.advance(13_000);
    const view = await w.rooms.get('host', code);
    expect(view.players.map((p) => p.online)).toEqual([true, false]);
  });

  it('expires after 30 idle minutes and releases its players', async () => {
    w.clock.advance(30 * 60_000 + 1);
    await expect(w.rooms.get('host', code)).rejects.toMatchObject({ code: 'ROOM_NOT_FOUND' });
    expect((await w.queue.join('guest', team())).status).toBe('waiting');
  });
});
