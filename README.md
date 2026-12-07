# Bighouse

Bighouse is a Cloudflare Workers multiplayer game server prototype using D1 for cross-room indexes and Durable Objects for live coordinated state.

## Architecture

- `RoomDO` is the authoritative owner for one game room. It stores compact room snapshots, processed action ids, event logs, and timers in SQLite-backed Durable Object storage.
- `LobbyDO` owns joinable room discovery for a game/mode shard and routes lobby joins to a room.
- `MatchmakerDO` owns pending tickets for a game/mode/region/skill shard and creates rooms when enough players are queued.
- D1 stores queryable metadata only: games, room index rows, match tickets, and match result summaries.
- Room and lobby WebSockets use the Durable Objects WebSocket Hibernation API. The DO accepts sockets with `ctx.acceptWebSocket()`, persists per-socket identity in `serializeAttachment()`, and reconstructs live socket routing from `ctx.getWebSockets()` after hibernation instead of relying on in-memory connection maps.

## Local Development

Install dependencies:

```sh
pnpm install
```

Run checks:

```sh
pnpm typecheck
pnpm test
```

Start the local Worker with the built frontend assets:

```sh
pnpm dev
```

Wrangler uses the remote Workers AI binding for bot turns during local development. Sign in with `pnpm exec wrangler login` to exercise Clef. For offline play, build the frontend and run `pnpm exec wrangler dev --local` to use the game's fallback strategy.

For frontend-only iteration, run the Vite dev server:

```sh
pnpm dev:frontend
```

The frontend package lives in `packages/frontend`. It is a Vue SPA built with Nuxt UI and uses separate routes for the portal, game lobbies, and immersive room play:

- `/`: game list
- `/game/:gameId/:mode`: game lobby with waiting room cards and lobby chat
- `/game/:gameId/:roomId`: immersive room host that owns networking, identity, QR sharing, reconnect, and guarded navigation while a lazy-loaded game package renders its own waiting and play experience. Room ids currently use the `room_` prefix, which keeps the room route distinct from lobby modes such as `default`.

The frontend opens a player information modal when no saved `playerId` exists. Direct room URLs do not open the room WebSocket or send `joinRoom` until the player submits that modal, which keeps shared room links from joining anonymous empty identities.

Per-game browser code lives in packages such as `packages/gomoku` and is loaded dynamically after entering a room, so the lobby does not download every game's bundle up front. Game packages consume the framework-free `@bighouse/ui` Web Components for player readiness, bot controls, chat, and lifecycle dialogs while keeping their board, table, or canvas layout independent.

The Worker has a cron trigger that runs every five minutes. It scans D1 room index rows for stale non-closed rooms, asks the authoritative `RoomDO` to verify that no live WebSocket clients remain, and closes abandoned rooms so they disappear from lobby lists and reject direct joins.

Apply D1 migrations for a local database when using Wrangler directly:

```sh
pnpm wrangler d1 migrations apply bighouse --local
```

The test suite applies migrations automatically through `@cloudflare/vitest-pool-workers`.

## HTTP API

List enabled games:

```sh
curl http://localhost:8787/games
```

Create a lobby room and automatically join it as host:

```sh
curl -X POST http://localhost:8787/games/gomoku/lobbies/default/rooms \
  -H 'content-type: application/json' \
  -d '{"playerId":"p1","displayName":"Alice"}'
```

List waiting lobby rooms:

```sh
curl http://localhost:8787/games/gomoku/lobbies/default/rooms
```

Join a specific room:

```sh
curl -X POST http://localhost:8787/rooms/room_id/join \
  -H 'content-type: application/json' \
  -d '{"playerId":"p2","displayName":"Bob"}'
```

Connect to a lobby WebSocket for lobby chat:

```text
ws://localhost:8787/games/gomoku/lobbies/default/ws?playerId=p1&displayName=Alice
```

Create a matchmaking ticket:

```sh
curl -X POST http://localhost:8787/games/gomoku/matchmaking/tickets \
  -H 'content-type: application/json' \
  -d '{"playerId":"p1","mode":"default","region":"apac","skill":"beginner"}'
```

Poll a queued ticket until it is matched:

```sh
curl http://localhost:8787/matchmaking/tickets/ticket_id
```

Cancel a matchmaking ticket:

```sh
curl -X DELETE http://localhost:8787/matchmaking/tickets/ticket_id
```

Inspect a room:

```sh
curl http://localhost:8787/rooms/room_id
```

Connect to a room WebSocket:

```text
ws://localhost:8787/rooms/room_id/ws?playerId=p1
```

## WebSocket Messages

Pass `playerId` in the WebSocket URL whenever it is known. That lets the Durable Object attach player tags at accept time, which is the fastest path for targeted snapshots, private chat, and presence. `displayName` may also be supplied in the URL.

`hello` and room `joinRoom` still bind identity after the socket is open for reconnect and legacy clients. This path is supported through the socket attachment that survives hibernation, but URL identity is preferred because WebSocket tags cannot be added after `ctx.acceptWebSocket()`.

Client messages:

- `hello`: `{ "type": "hello", "playerId": "p1", "displayName": "Alice" }`
- `joinRoom`: `{ "type": "joinRoom", "playerId": "p1" }`
- `leaveRoom`: `{ "type": "leaveRoom", "playerId": "p1" }`
- `ready`: `{ "type": "ready", "playerId": "p2", "ready": true }`
- `transferHost`: `{ "type": "transferHost", "playerId": "p1", "targetPlayerId": "p2" }`
- `startGame`: `{ "type": "startGame", "playerId": "p1" }`
- `action`: `{ "type": "action", "playerId": "p1", "clientActionId": "a1", "expectedVersion": 2, "action": { "type": "placeStone", "payload": { "x": 0, "y": 0 } } }`
- `chat`: `{ "type": "chat", "playerId": "p1", "body": "hello" }`
- `chat` private: `{ "type": "chat", "playerId": "p1", "targetPlayerId": "p2", "body": "secret" }`
- `chat` team: `{ "type": "chat", "playerId": "p1", "channel": "team", "expectedTeam": { "teamId": "A", "playerIds": ["p1", "p3"] }, "body": "중앙으로 가요" }`
- `gameSignal`: `{ "type": "gameSignal", "playerId": "p3", "signal": { "type": "suggestMove", "payload": { "matchId": "match-id", "turnId": 1, "rollId": "roll-id", "pieceId": "A1", "pathId": "outer" } } }`
- `ping`: `{ "type": "ping", "nonce": "n1" }`

Server messages include `roomId`, `version`, and `serverTime` and use these types:

- `snapshot`
- `event`
- `privateEvent`
- `chat`
- `ack`
- `error`
- `presence`
- `roomClosed`
- `pong`

The application-level string message `ping` receives an automatic `pong` response in room and lobby Durable Objects without waking a hibernated object. JSON `ping` messages are also accepted and return typed `pong` messages.

`playerId` can be any stable unique value for the player. A human-readable `displayName` is recommended so chat messages and presence UI can show a friendly label without treating it as identity.

## Bot moves

Chess, Gomoku, One Card, Indian Poker and Tank Battle offer Clef the legal moves available to the bot and the game information its seat can see. The card and tank games rank moves by the probabilities from `@cf/cloudflare/clef`. They sample a rank independently each turn. Chess and Gomoku verify candidate moves on the board before sampling.

| Difficulty | First | Second | Third |
| --- | ---: | ---: | ---: |
| High | 100% | 0% | 0% |
| Medium | 80% | 20% | 0% |
| Low | 40% | 40% | 20% |

With two options, a third-rank draw selects the second move. A forced move plays immediately. If inference fails or times out, the game uses its existing local bot strategy for that turn.

For chess, Clef assesses whether to attack or defend and ranks legal moves using replayable SAN variations. Every candidate includes its score change from the moving side's perspective. The verifier ranks moves by that change, using Clef’s plan and suggestions to break ties. Low and Medium evaluate the resulting position after one ply. High examines each legal opponent reply and selected continuations through three plies, including every legal escape when checked. It takes an immediate mate, preserves verified mates in two and screens for immediate mating or material threats.

Chess scores material, piece placement and exposed pieces in centipawns. Draws score zero and mate uses a separate large signed score. The model receives check evasions (king moves, captures and interpositions), knight forks against the king and major pieces, direct king opposition and the four-piece trébuchet. Offline move selection uses the same board evaluation.

Gomoku takes an immediate five or restricts play to legal blocks of an immediate five. For a turn with multiple choices, Clef assesses whether it is safe to attack and ranks candidate coordinates in one call. The bot checks the top three suggestions alongside its own attacking and defensive candidates. It plays each on a private board and searches the opponent’s replies. High searches four plies, Medium three and Low two, with up to four extra forced replies. Both colors obey the room’s double-three rule.

The bot estimates the change in winning chances from the current board using the search score and eight seeded continuations played to the end. A draw earns half a point. The estimate gives the search forecast twice the weight of the rollout average. These estimates compare moves within this bot’s experiment and have not been calibrated against human games. For equal changes the bot prefers a faster win or slower loss, then the strategy and coordinates Clef recommended. If the model is unavailable the local candidates go through the same verification. Sampling excludes searched losses when there is a surviving move and keeps searched wins when available.

| Chess and Gomoku difficulty | First verified move | Second | Third |
| --- | ---: | ---: | ---: |
| High | 100% | 0% | 0% |
| Medium | 80% | 20% | 0% |
| Low | 70% | 25% | 5% |

## Built-In Games

`gomoku`

- Two-player board game.
- Lobby-created rooms stay `waiting` until every non-host player is ready and the host starts the game.
- Public state includes board, turn, move count, last move, and winner.
- Private state contains the player's stone color.
- Server validation rejects stale turns, occupied cells, and double-three moves, then computes the winner. The browser also disables occupied and double-three cells for immediate feedback.

`card-demo`

- Two to four players.
- Public state includes discard pile, deck count, current turn, round, and each hand count.
- Private state contains the player's hand.
- Played cards are public events; drawn cards are private events.

`indian-poker`

- Two players. Each hand antes both stacks and deals one card per player, face out.
- Public state includes the round, pot, ante, both chip stacks, both wagers, the amount to call, the raise count, and the turn.
- Private state contains the opponent's card. A player's own card is masked as `"hidden"` until the round opens, which is the whole game: you read the other forehead instead of your own.
- Betting actions are `check`, `bet`, `call`, `raise`, `double`, and `die`. `double` is server-computed as the outstanding call plus an equal raise.
- Matching the wagers, by a call or by both players checking, opens the cards. The higher rank takes the pot and equal ranks refund each contribution. Uncalled chips are returned so an all-in short stack never loses more than it risked.
- Chips persist across rounds in the same room. Both players must send `nextRound` before a new hand is dealt, and the match finishes once a player cannot ante again.
- Room config accepts `startingChips` (default 100), `ante` (default 5), and `maxRaises` (default 4).

`yutnori`

- Korean Yutnori with four pieces per team and server-authoritative throws, stacks, captures, shortcuts, back-do, and finishing.
- `/game/yutnori/solo` requires exactly two players; `/game/yutnori/team-2v2` requires exactly four. Room creation, matchmaking, start, restart, and rematch enforce mode limits. Bots are disabled.
- Seats 0/2 form team A, seats 1/3 form team B. Teams alternate turns; teammates alternate the controller role. Only the controller throws and confirms moves. Teammates send private move suggestions and use the common chat's team channel.
- Shared Three.js throws use the server's four faces, seed, and 1,800 ms timeline. A large centered overlay shows the throw and an 800 ms result reveal, with optional synthesized wood-impact sounds; the board resumes afterward. WebGL failure/context loss uses static faces; reduced motion, hidden tabs, and an offscreen scene settle immediately. Optional turn vibration is deduplicated within the browser session.
- The playful pastel game table uses a rounded toy-like board frame and tactile blue circular/coral rounded-square pieces, with stacked silhouettes/counts directly on the board. Movement follows the confirmed path; captured pieces bounce back to their reserve. Fork arrows mark available route choices.
- Yut/mo grant another throw before movement. All collected results may then be used in any order: select a piece, tap a labeled board destination to preview the move, and confirm once with `commitMoves`. Captures stop the sequence, start a new turn for the same controller, preserve every unspent result, and require a throw first. The board shows ghost placements, original positions, undo, and a single final confirmation instead of a separate plan-add form.
- Round stick faces show three X marks; flat faces are blank except the marked stick's small red dot.
- Back-do is enabled by default and configurable when creating a lobby room. Landing on the start node does not finish a piece: it must advance through the exit. Four finished pieces win immediately.
- Game metadata exposes `modes` and `supportsBots`; the adapter's `getTeams()` supplies server-owned membership to snapshots and room messaging. `gameSignal` delivers `yutnori.suggestion` as a team-only `privateEvent` without advancing the game version. Team chat validates `expectedTeam` against current membership and is never replayed to a later team member.

Create a team room locally:

```sh
curl -X POST http://localhost:8787/games/yutnori/lobbies/team-2v2/rooms \
  -H 'content-type: application/json' \
  -d '{"playerId":"p1","displayName":"민수","config":{"backDo":true}}'
```

See [the Korean Yutnori rules and protocol guide](docs/yutnori.md) for exact routes, turn order, movement examples, team privacy, rendering behavior, and verification scenarios. See [the online-game guide](docs/online-game-guide.md#13-modes-teams-and-transient-game-signals) for the reusable SDK contracts.

## Deployment Notes

Before deploying to a real Cloudflare account:

1. Replace the placeholder `database_id` in `wrangler.jsonc`.
2. Apply D1 migrations remotely:

```sh
pnpm wrangler d1 migrations apply bighouse --remote
```

3. Deploy:

```sh
pnpm run deploy
```
