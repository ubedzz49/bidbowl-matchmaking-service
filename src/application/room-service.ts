import { conflict, forbidden, notFound } from '../domain/errors.js';
import { isAlive } from '../domain/queue.js';
import {
  MIN_ROOM_PLAYERS,
  assertHost,
  assertOpen,
  makeCode,
  member,
  reopen,
} from '../domain/room.js';
import { buildSeats } from '../domain/seats.js';
import type { Actor, GameTicket, Room, RoomSettings, TeamChoice } from '../domain/types.js';
import type { Games } from './games.js';
import type { Clock, Random, Store, TeamCatalog, Tx } from './ports.js';
import { freeUser, removeFromRoom } from './moving.js';
import { readGame, readRoom, readUser, writeRoom, writeUser } from './state.js';

export interface RoomView extends RoomSettings {
  code: string;
  status: Room['status'];
  hostId: string;
  players: { userId: string; name: string; team: TeamChoice; ready: boolean; host: boolean; online: boolean }[];
  game?: GameTicket;
}

interface Deps {
  store: Store;
  clock: Clock;
  random: Random;
  catalog: TeamCatalog;
  games: Games;
}

export class RoomService {
  constructor(private readonly deps: Deps) {}

  async create(actor: Actor, team: TeamChoice, settings: RoomSettings): Promise<RoomView> {
    await this.deps.games.reconcile(actor.userId);
    const code = await this.deps.store.transact(async (tx) => {
      const user = await freeUser(tx, actor.userId);
      let code = makeCode((n) => this.deps.random.int(n));
      while (await readRoom(tx, code)) code = makeCode((n) => this.deps.random.int(n));
      writeRoom(tx, {
        ...settings,
        code,
        status: 'open',
        hostId: actor.userId,
        players: [this.newPlayer(actor, team)],
        kicked: [],
      });
      writeUser(tx, actor.userId, { ...user, room: code });
      return code;
    });
    return this.get(actor.userId, code);
  }

  /** Members polling the room keeps them online and the room alive. */
  get(userId: string, code: string): Promise<RoomView> {
    return this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      const me = room.players.find((p) => p.userId === userId);
      if (me) {
        me.lastSeen = this.deps.clock.now();
        writeRoom(tx, room);
      }
      return this.view(tx, room, userId);
    });
  }

  async join(actor: Actor, code: string, team: TeamChoice): Promise<RoomView> {
    await this.deps.games.reconcile(actor.userId);
    await this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      if (room.players.some((p) => p.userId === actor.userId)) return;
      const user = await freeUser(tx, actor.userId);
      if (room.kicked.includes(actor.userId)) throw forbidden('The host removed you from this room.', 'KICKED');
      assertOpen(room);
      if (room.players.length >= room.maxPlayers) throw conflict('ROOM_FULL', 'This room is full.');
      room.players.push(this.newPlayer(actor, team));
      writeRoom(tx, room);
      writeUser(tx, actor.userId, { ...user, room: code });
    });
    return this.get(actor.userId, code);
  }

  setTeam(userId: string, code: string, team: TeamChoice): Promise<RoomView> {
    return this.update(userId, code, (room) => {
      assertOpen(room);
      member(room, userId).team = team;
    });
  }

  settings(userId: string, code: string, patch: Partial<RoomSettings>): Promise<RoomView> {
    return this.update(userId, code, (room) => {
      assertHost(room, userId);
      assertOpen(room);
      if (patch.maxPlayers !== undefined && patch.maxPlayers < room.players.length) {
        throw conflict('TOO_MANY_PLAYERS', 'More players are already in the room than that.');
      }
      Object.assign(room, patch);
    });
  }

  ready(userId: string, code: string, ready: boolean): Promise<RoomView> {
    return this.update(userId, code, (room) => {
      assertOpen(room);
      member(room, userId).ready = ready;
    });
  }

  async start(userId: string, code: string): Promise<RoomView> {
    const pending = await this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      assertHost(room, userId);
      assertOpen(room);
      if (room.players.length < MIN_ROOM_PLAYERS) {
        throw conflict('NOT_ENOUGH_PLAYERS', 'Invite at least one more player to start.');
      }
      const now = this.deps.clock.now();
      const gone = room.players.filter((p) => p.userId !== userId && !isAlive(p.lastSeen, now));
      if (gone.length) {
        const names = gone.map((p) => p.team.name).join(', ');
        throw conflict('PLAYERS_AWAY', `Not here right now: ${names}. Wait for them, or remove them to start.`);
      }
      const gameId = this.deps.random.uuid();
      room.status = 'playing';
      room.gameId = gameId;
      writeRoom(tx, room);
      return this.deps.games.claim(tx, {
        request: {
          gameId,
          source: 'friends',
          roomCode: code,
          format: room.format,
          tournament: room.tournament,
          seats: buildSeats(room.players, this.deps.catalog, room.fillWithCpu ? room.maxPlayers : room.players.length),
        },
      });
    });
    if (!(await this.deps.games.launch(pending))) {
      throw conflict('GAME_UNAVAILABLE', 'The match could not be started. Try again in a moment.');
    }
    return this.get(userId, code);
  }

  /** Leaving a room whose match is on also gives that match up. */
  async leave(userId: string, code: string): Promise<void> {
    const inItsGame = await this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      const { game } = await readUser(tx, userId);
      return game !== undefined && game.gameId === room.gameId;
    });
    if (inItsGame) await this.deps.games.quit(userId);
    await this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      member(room, userId);
      await removeFromRoom(tx, room, userId);
    });
  }

  kick(userId: string, code: string, targetId: string): Promise<RoomView> {
    return this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      assertHost(room, userId);
      assertOpen(room);
      if (targetId === userId) throw conflict('CANNOT_KICK_SELF', 'Use leave to get out of the room.');
      member(room, targetId);
      room.kicked.push(targetId);
      await removeFromRoom(tx, room, targetId);
      return this.view(tx, room, userId);
    });
  }

  async rematch(userId: string, code: string): Promise<RoomView> {
    await this.deps.games.reconcile(userId);
    return this.update(userId, code, (room) => {
      // reconcile has already reopened the room if the game is over
      if (room.status === 'playing') throw conflict('GAME_IN_PROGRESS', 'The match is still being played.');
      if (room.status === 'closed') reopen(room);
    });
  }

  private update(userId: string, code: string, change: (room: Room) => void): Promise<RoomView> {
    return this.deps.store.transact(async (tx) => {
      const room = await this.load(tx, code);
      member(room, userId).lastSeen = this.deps.clock.now();
      change(room);
      writeRoom(tx, room);
      return this.view(tx, room, userId);
    });
  }

  private async load(tx: Tx, code: string): Promise<Room> {
    const room = await readRoom(tx, code);
    if (!room) throw notFound('No room with that code. It may have expired.', 'ROOM_NOT_FOUND');
    return room;
  }

  private newPlayer(actor: Actor, team: TeamChoice) {
    return { userId: actor.userId, name: actor.name, team, ready: false, lastSeen: this.deps.clock.now() };
  }

  private async view(tx: Tx, room: Room, viewerId: string): Promise<RoomView> {
    const now = this.deps.clock.now();
    const view: RoomView = {
      code: room.code,
      status: room.status,
      hostId: room.hostId,
      format: room.format,
      tournament: room.tournament,
      maxPlayers: room.maxPlayers,
      fillWithCpu: room.fillWithCpu,
      players: room.players.map((p) => ({
        userId: p.userId,
        name: p.name,
        team: p.team,
        ready: p.ready,
        host: p.userId === room.hostId,
        online: isAlive(p.lastSeen, now),
      })),
    };
    if (room.gameId && room.players.some((p) => p.userId === viewerId)) {
      const game = await readGame(tx, room.gameId);
      const seat = game?.seats.findIndex((s) => s.userId === viewerId) ?? -1;
      if (seat >= 0) view.game = this.deps.games.ticket(room.gameId, seat, viewerId);
    }
    return view;
  }
}
