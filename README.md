# bidbowl-matchmaking-service

Online queue and friend rooms for Bid & Bowl. All state is in Redis, so any number of instances can run side by side. The API and rules are defined in `CONTRACT.md` in the docs repo.

## Run

The engine must be checked out next to this folder and built (`cd ../engine && npm ci`).

```sh
npm ci
REDIS_URL=redis://127.0.0.1:6379 TICKET_SECRET=dev INTERNAL_TOKEN=dev \
  GAME_SERVICE_URL=http://127.0.0.1:4002 npm run dev
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 4001 | HTTP port |
| `LOG_LEVEL` | info | pino level |
| `REDIS_URL` | required | |
| `TICKET_SECRET` | required | signs game tickets, same value as the game service |
| `INTERNAL_TOKEN` | required | sent to the game service |
| `GAME_SERVICE_URL` | required | |
| `QUEUE_WINDOW_MS` | 180000 | how long the queue waits |
| `QUEUE_FORMAT` | blitz | format of online games |
| `QUEUE_TOURNAMENT` | knockout | tournament of online games |

## Test

```sh
npm test                                              # in memory fakes
TEST_REDIS_URL=redis://127.0.0.1:6379 npm test        # adds Redis tests, which FLUSH that database
npm run typecheck && npm run build
docker build --build-context engine=../engine .
```

## Layout

- `src/domain`: queue and room rules, seat naming, tickets. Pure.
- `src/application`: `QueueService`, `RoomService` and `Games` (claim, launch, finish), with ports.
- `src/infra`: Redis store, game service client, event consumer.
- `src/http`: Fastify routes and input parsing.

## How it stays consistent

Every change is one `Store.transact` call: WATCH the keys that are read, then MULTI/EXEC, and retry on conflict. Creating a game is two steps. The transaction that fills the queue (or starts a room) records a pending game with a lease, and only that instance calls the game service. On failure the players go back to the queue, or the room reopens. If an instance dies in between, another retries after the lease (15s), which is safe because game creation is idempotent on `gameId`.

Game results arrive on the `bidbowl:events` stream in the `matchmaking` consumer group. As a fallback, the game service is asked for a game's status before a user is refused for already having one.
