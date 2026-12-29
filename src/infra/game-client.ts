import type { GameClient } from '../application/ports.js';
import type { CreateGameRequest } from '../domain/types.js';

const TIMEOUT_MS = 5_000;

export class HttpGameClient implements GameClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async create(request: CreateGameRequest): Promise<void> {
    const res = await this.call('/internal/games', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      correlationId: request.gameId,
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`game service answered ${res.status}`);
  }

  async quit(gameId: string, userId: string): Promise<void> {
    const res = await this.call(`/internal/games/${encodeURIComponent(gameId)}/quit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId }),
      correlationId: gameId,
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`game service answered ${res.status}`);
  }

  async status(gameId: string): Promise<'live' | 'finished' | 'gone'> {
    const res = await this.call(`/internal/games/${encodeURIComponent(gameId)}`, { correlationId: gameId });
    if (!res.ok) throw new Error(`game service answered ${res.status}`);
    const body = (await res.json()) as { status: 'live' | 'finished' | 'gone' };
    return body.status;
  }

  private call(path: string, init: RequestInit & { correlationId: string }): Promise<Response> {
    const { correlationId, headers, ...rest } = init;
    return fetch(new URL(path, this.baseUrl), {
      ...rest,
      headers: { ...headers, 'x-internal-token': this.token, 'x-correlation-id': correlationId },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }
}
