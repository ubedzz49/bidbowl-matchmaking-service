import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyError, type FastifyBaseLogger, type FastifyRequest } from 'fastify';
import type { Games } from '../application/games.js';
import type { Store, TeamCatalog } from '../application/ports.js';
import type { QueueService } from '../application/queue-service.js';
import type { RoomService } from '../application/room-service.js';
import { AppError, badRequest } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';
import { parseReady, parseSettings, parseSettingsPatch, parseTarget, parseTeam } from './parse.js';

export interface AppDeps {
  store: Store;
  catalog: TeamCatalog;
  games: Games;
  queue: QueueService;
  rooms: RoomService;
  logger?: FastifyBaseLogger;
}

/** The gateway sets these headers after checking the token and strips any sent by the client. */
function actor(req: FastifyRequest): Actor {
  const userId = req.headers['x-user-id'];
  if (typeof userId !== 'string' || !userId || userId.length > 100) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to play.');
  }
  const raw = req.headers['x-user-name'];
  try {
    return { userId, name: typeof raw === 'string' && raw ? decodeURIComponent(raw) : 'Player' };
  } catch {
    throw badRequest('x-user-name is not correctly encoded.');
  }
}

type CodeRoute = { Params: { code: string } };

export function buildApp(deps: AppDeps) {
  const app = Fastify({
    ...(deps.logger ? { loggerInstance: deps.logger } : { logger: false }),
    bodyLimit: 8 * 1024,
    requestIdHeader: 'x-correlation-id',
    logController: new LogController({ requestIdLogLabel: 'correlationId' }),
    genReqId: () => randomUUID(),
  });

  // clients post without a body to ready, start, leave and rematch, often with a JSON content type
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : undefined);
    } catch {
      done(badRequest('The request body is not valid JSON.'));
    }
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.code(status).send({
      error:
        status >= 500
          ? { code: 'INTERNAL', message: 'Something went wrong. Try again.' }
          : { code: 'BAD_REQUEST', message: err.message },
    });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } }),
  );

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await deps.store.ping();
      return { ok: true };
    } catch {
      return reply.code(503).send({ error: { code: 'NOT_READY', message: 'Redis is not reachable.' } });
    }
  });

  app.post('/play/queue', async (req) => deps.queue.join(actor(req).userId, parseTeam(req.body, deps.catalog)));
  app.get('/play/queue', async (req) => deps.queue.poll(actor(req).userId));
  app.delete('/play/queue', async (req) => deps.queue.leave(actor(req).userId));
  app.post('/play/queue/ready', async (req) => deps.queue.ready(actor(req).userId));

  app.post('/play/rooms', async (req, reply) => {
    const room = await deps.rooms.create(actor(req), parseTeam(req.body, deps.catalog), parseSettings(req.body));
    return reply.code(201).send(room);
  });
  const code = (req: FastifyRequest<CodeRoute>) => req.params.code.toUpperCase();
  app.get<CodeRoute>('/play/rooms/:code', async (req) => deps.rooms.get(actor(req).userId, code(req)));
  app.post<CodeRoute>('/play/rooms/:code/join', async (req) =>
    deps.rooms.join(actor(req), code(req), parseTeam(req.body, deps.catalog)),
  );
  app.patch<CodeRoute>('/play/rooms/:code/team', async (req) =>
    deps.rooms.setTeam(actor(req).userId, code(req), parseTeam(req.body, deps.catalog)),
  );
  app.patch<CodeRoute>('/play/rooms/:code/settings', async (req) =>
    deps.rooms.settings(actor(req).userId, code(req), parseSettingsPatch(req.body)),
  );
  app.post<CodeRoute>('/play/rooms/:code/ready', async (req) =>
    deps.rooms.ready(actor(req).userId, code(req), parseReady(req.body)),
  );
  app.post<CodeRoute>('/play/rooms/:code/start', async (req) => deps.rooms.start(actor(req).userId, code(req)));
  app.post<CodeRoute>('/play/rooms/:code/leave', async (req, reply) => {
    await deps.rooms.leave(actor(req).userId, code(req));
    return reply.code(204).send();
  });
  app.post<CodeRoute>('/play/rooms/:code/kick', async (req) =>
    deps.rooms.kick(actor(req).userId, code(req), parseTarget(req.body)),
  );
  app.post<CodeRoute>('/play/rooms/:code/rematch', async (req) => deps.rooms.rematch(actor(req).userId, code(req)));

  app.get('/play/active', async (req) => ({ game: await deps.games.activeTicket(actor(req).userId) }));

  app.delete('/play/active', async (req, reply) => {
    const { userId } = actor(req);
    const room = await deps.games.quit(userId);
    if (room) await deps.rooms.leave(userId, room);
    return reply.code(204).send();
  });

  return app;
}
