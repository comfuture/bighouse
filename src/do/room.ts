import { selectBotMove } from "../core/bot-decision";
import { requirePlayerTeam, roomTeams } from "../core/teams";
import { resolvePlayerLimits } from "../core/game-settings";
import { DurableObject } from "cloudflare:workers";
import { normalizeChatBody, type ChatInput, type ChatMessage } from "../core/chat";
import { GameServerError } from "../core/errors";
import type {
  BotDifficulty,
  ClientGameAction,
  GameEvent,
  GameAction,
  JsonObject,
  PlayerSeat,
  RoomInterruption,
  RoomState,
  TimerIntent
} from "../core/game";
import { cloneState, privateEventsFor, publicEvents } from "../core/game";
import { createId, roomDoName } from "../core/ids";
import {
  decodeClientMessage,
  encodeServerMessage,
  type ClientMessage,
  type ServerMessage,
  type SnapshotPayload
} from "../core/protocol";
import { normalizeLegacyStage } from "../games/legacy-stage";
import { getGameDefinition } from "../games/registry";
import { D1Repository } from "../storage/d1";
import type { Env } from "../types";

export type InitializeRoomInput = {
  roomId: string;
  roomName?: string;
  fixed?: boolean;
  gameId: string;
  mode: string;
  minPlayers: number;
  maxPlayers: number;
  config?: JsonObject;
};

export type JoinRoomInput = {
  playerId: string;
  displayName?: string;
};

export type AddBotInput = {
  hostPlayerId: string;
  difficulty: BotDifficulty;
  count?: number;
  displayName?: string;
};

export type RemoveBotInput = {
  hostPlayerId: string;
  botPlayerId: string;
};

export type RoomSummary = {
  roomId: string;
  roomName?: string;
  fixed?: boolean;
  gameId: string;
  mode: string;
  phase: RoomState["phase"];
  version: number;
  playerCount: number;
  readyCount: number;
  minPlayers: number;
  maxPlayers: number;
  hostPlayerId?: string;
  activeInterruption?: RoomInterruption;
};

export type ActionAck = {
  version: number;
  events: GameEvent[];
};

export type ActionResultEnvelope =
  | { ok: true; ack: ActionAck }
  | { ok: false; error: { code: string; message: string; status: number; details?: unknown } };

export type RoomCommandResultEnvelope =
  | { ok: true; summary: RoomSummary }
  | { ok: false; error: { code: string; message: string; status: number; details?: unknown } };

export type CleanupStaleRoomInput = {
  now?: number;
  waitingIdleMs?: number;
  activeIdleMs?: number;
};

export type CleanupStaleRoomResult = {
  cleaned: boolean;
  reason:
    | "missing_state"
    | "already_closed"
    | "connected_clients"
    | "not_idle"
    | "stale_no_connections"
    | "persistent_room";
  summary?: RoomSummary;
};

type RoomStateRow = {
  id: number;
  state_json: string;
};

type ProcessedActionRow = {
  ack_json: string;
};

type TimerRow = {
  id: string;
  kind: TimerIntent["kind"];
  run_at: number;
  payload_json: string | null;
};

type SocketAttachment = {
  playerId?: string;
  displayName?: string;
};

export class RoomDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    });
  }

  async initialize(input: InitializeRoomInput): Promise<RoomSummary> {
    const definition = getGameDefinition(input.gameId);
    const limits = definition.modes ? resolvePlayerLimits(definition, input) : input;
    await new D1Repository(this.env.DB).upsertGame(definition.metadata);
    const existing = this.loadState();
    if (existing) {
      let mutated = false;
      if (input.roomName && existing.room.roomName !== input.roomName) {
        existing.room.roomName = input.roomName;
        mutated = true;
      }
      if (input.fixed && !existing.room.fixed) {
        existing.room.fixed = true;
        mutated = true;
      }
      if ((existing.room.fixed || definition.persistentWorld) && existing.phase === "closed") {
        existing.phase = "active";
        delete existing.closedAt;
        mutated = true;
      }
      if (mutated) {
        existing.updatedAt = Date.now();
        this.saveState(existing);
      }
      return this.toSummary(existing);
    }

    const now = Date.now();
    const config = { ...input.config };
    if (!config.seed) {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      config.seed = String(arr[0]);
    }

    const room = {
      roomId: input.roomId,
      ...(input.roomName ? { roomName: input.roomName } : {}),
      ...(input.fixed ? { fixed: true } : {}),
      gameId: input.gameId,
      mode: input.mode,
      minPlayers: limits.minPlayers,
      maxPlayers: limits.maxPlayers,
      config,
      createdAt: now
    };
    const state: RoomState = {
      room,
      phase: definition.persistentWorld ? "active" : "waiting",
      version: 0,
      players: [],
      stageState: definition.initialStageState({ room, players: [], now }),
      playerStates: {},
      updatedAt: now
    };

    this.saveState(state);
    await this.rescheduleRoomTimers(state, definition, now);
    return this.toSummary(state);
  }

  async join(input: JoinRoomInput): Promise<RoomSummary> {
    // Awaiting D1 lets other requests run, so fetch the saved profile before
    // loading the state this call mutates. Everything from requireState() to
    // saveState() below must stay synchronous.
    const savedProfile = await this.loadJoinProfile(input.playerId);
    const state = this.requireState();
    this.clearDisconnectTimer(input.playerId);
    const existing = state.players.find((player) => player.playerId === input.playerId);
    if (existing) {
      const wasConnected = existing.connected;
      existing.connected = true;
      existing.ready = existing.ready ?? false;
      if (input.displayName) {
        existing.displayName = input.displayName;
      }
      delete state.emptySince;
      state.updatedAt = Date.now();
      this.saveState(state);
      if (!wasConnected) {
        this.broadcastPresence(state, input.playerId, true);
        this.broadcastSnapshots(state);
      }
      return this.toSummary(state);
    }

    if (state.phase === "closed") {
      throw new GameServerError("room_closed", "Room is closed", 409);
    }
    const definition = getGameDefinition(state.room.gameId);
    const isPersistentWorld = Boolean(definition.persistentWorld);
    if (!isPersistentWorld && state.phase !== "waiting" && !state.activeInterruption) {
      throw new GameServerError("invalid_room_phase", "New players can only join waiting rooms", 409);
    }
    if (state.players.length >= state.room.maxPlayers) {
      throw new GameServerError("room_full", "Room is full", 409);
    }

    const now = Date.now();
    const player: PlayerSeat = {
      playerId: input.playerId,
      seat: state.players.length,
      connected: true,
      ready: isPersistentWorld,
      joinedAt: now,
      ...(input.displayName ? { displayName: input.displayName } : {})
    };
    if (state.players.length === 0) {
      state.room.hostPlayerId = input.playerId;
    }
    state.players.push(player);
    let joinEvents: GameEvent[] = [];
    if (isPersistentWorld) {
      state.phase = "active";
      state.playerStates[player.playerId] = definition.initialPlayerState(player, { room: state.room, now, stageState: state.stageState });
      if (definition.onPlayerJoin) {
        const applied = definition.onPlayerJoin({ state: cloneState(state), now }, player, savedProfile);
        Object.assign(state, applied.state);
        joinEvents = applied.events;
      }
    } else {
      state.playerStates[player.playerId] = definition.initialPlayerState(player, { room: state.room, now, stageState: state.stageState });
    }
    delete state.emptySince;
    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleRoomTimers(state, definition, now);
    this.broadcastPresence(state, input.playerId, true);
    if (isPersistentWorld) {
      this.broadcastToPlayer(player.playerId, this.message(state, "snapshot", this.createSnapshot(state, player.playerId)));
      if (joinEvents.length > 0) {
        this.deliverEvents(state, joinEvents, definition);
      }
    } else {
      this.broadcastSnapshots(state);
    }
    return this.toSummary(state);
  }

  async leave(playerId: string): Promise<RoomSummary> {
    this.clearDisconnectTimer(playerId);
    const state = this.requireState();
    const player = state.players.find((candidate) => candidate.playerId === playerId);
    if (!player) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }

    if (state.phase === "active") {
      return this.handleActivePlayerLeave(state, playerId);
    }

    if (state.phase === "waiting") {
      state.players.splice(state.players.indexOf(player), 1);
      delete state.playerStates[playerId];
      this.resetSeats(state.players);
      if (state.room.hostPlayerId === playerId) {
        const nextHost = nextHumanHost(state.players);
        if (nextHost) {
          state.room.hostPlayerId = nextHost.playerId;
        } else {
          delete state.room.hostPlayerId;
        }
      }
      player.connected = false;
      player.ready = false;
    } else {
      player.connected = false;
    }
    const now = Date.now();
    state.updatedAt = now;
    const hasHumanPlayers = state.players.some((candidate) => !isBotPlayer(candidate));
    if (state.phase === "waiting" && (state.players.length === 0 || !hasHumanPlayers)) {
      state.phase = "closed";
      state.closedAt = now;
      state.emptySince = now;
    } else if (state.players.every((candidate) => !candidate.connected)) {
      state.emptySince = now;
    } else {
      delete state.emptySince;
    }
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    this.broadcastPresence(state, playerId, false);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async refreshLobbyStatus(): Promise<RoomSummary> {
    const state = this.requireState();
    const definition = getGameDefinition(state.room.gameId);
    if (state.room.fixed || definition.persistentWorld) {
      if (state.phase !== "active") {
        state.phase = "active";
        delete state.closedAt;
        state.updatedAt = Date.now();
        this.saveState(state);
        await this.persistRoomIndex(state);
      }
      return this.toSummary(state);
    }
    if (state.phase === "waiting" && state.players.length > 0 && state.players.every((player) => !player.connected)) {
      const now = Date.now();
      state.phase = "closed";
      state.closedAt = now;
      state.emptySince = now;
      state.updatedAt = now;
      state.version += 1;
      this.saveState(state);
      await this.persistRoomIndex(state);
      await this.rescheduleTimers([]);
    }
    return this.toSummary(state);
  }

  private async handleActivePlayerLeave(state: RoomState, playerId: string): Promise<RoomSummary> {
    const now = Date.now();
    const definition = getGameDefinition(state.room.gameId);
    const isPersistentWorld = Boolean(definition.persistentWorld);

    if (isPersistentWorld) {
      const leavingSeat = state.players.find((candidate) => candidate.playerId === playerId);
      // Capture the profile now, but write it to D1 only after the room state
      // is saved: awaiting earlier would let other requests interleave.
      const leavingState = cloneState(state);
      let leaveEvents: GameEvent[] = [];
      if (definition.onPlayerLeave) {
        const applied = definition.onPlayerLeave({ state: cloneState(state), now }, playerId);
        Object.assign(state, applied.state);
        leaveEvents = applied.events;
      }
      const idx = state.players.findIndex((candidate) => candidate.playerId === playerId);
      if (idx >= 0) {
        state.players.splice(idx, 1);
      }
      delete state.playerStates[playerId];
      this.resetSeats(state.players);
      if (state.room.hostPlayerId === playerId) {
        const nextHost = nextHumanHost(state.players);
        if (nextHost) {
          state.room.hostPlayerId = nextHost.playerId;
        } else {
          delete state.room.hostPlayerId;
        }
      }
      if (state.players.length === 0) {
        state.emptySince = now;
      } else {
        delete state.emptySince;
      }
      state.updatedAt = now;
      state.version += 1;
      this.saveState(state);
      await this.persistPlayerProfile(leavingState, definition, playerId, leavingSeat?.displayName);
      await this.persistRoomIndex(state);
      await this.rescheduleRoomTimers(state, definition, now);
      this.broadcastPresence(state, playerId, false);
      if (leaveEvents.length > 0) {
        this.deliverEvents(state, leaveEvents, definition);
      }
      return this.toSummary(state);
    }

    const playerIndex = state.players.findIndex((candidate) => candidate.playerId === playerId);
    const [leftPlayer] = state.players.splice(playerIndex, 1);
    delete state.playerStates[playerId];
    this.resetSeats(state.players);

    if (state.room.hostPlayerId === playerId) {
      const nextHost = nextHumanHost(state.players);
      if (nextHost) {
        state.room.hostPlayerId = nextHost.playerId;
      } else {
        delete state.room.hostPlayerId;
      }
    }

    const hasHumanPlayers = state.players.some((candidate) => !isBotPlayer(candidate));
    if (state.players.length === 0 || !hasHumanPlayers) {
      state.phase = "closed";
      state.closedAt = now;
      delete state.activeInterruption;
      state.emptySince = now;
    } else {
      delete state.emptySince;
      state.activeInterruption = {
        reason: "player_left",
        playerId,
        ...(leftPlayer?.displayName ? { displayName: leftPlayer.displayName } : {}),
        hostPlayerId: state.room.hostPlayerId!,
        createdAt: now
      };
    }

    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleTimers([]);
    this.broadcastPresence(state, playerId, false);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async setReady(playerId: string, ready: boolean): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.phase !== "waiting") {
      throw new GameServerError("invalid_room_phase", "Ready state can only change while waiting", 409);
    }
    const player = state.players.find((candidate) => candidate.playerId === playerId);
    if (!player) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }
    player.ready = ready;
    state.updatedAt = Date.now();
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async transferHost(playerId: string, targetPlayerId: string): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.room.hostPlayerId !== playerId) {
      throw new GameServerError("forbidden", "Only the host can transfer host authority", 403);
    }
    const targetPlayer = state.players.find((candidate) => candidate.playerId === targetPlayerId);
    if (!targetPlayer) {
      throw new GameServerError("player_not_found", "Target player is not in this room", 404);
    }
    if (isBotPlayer(targetPlayer)) {
      throw new GameServerError("invalid_action", "Host authority can only be transferred to a human player", 409);
    }
    state.room.hostPlayerId = targetPlayerId;
    state.updatedAt = Date.now();
    state.version += 1;
    this.saveState(state);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async addBot(input: AddBotInput): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.room.hostPlayerId !== input.hostPlayerId) {
      throw new GameServerError("forbidden", "Only the host can add bot players", 403);
    }
    if (state.phase !== "waiting" && !state.activeInterruption) {
      throw new GameServerError("invalid_room_phase", "Bot players can only be added before a game starts or while restarting", 409);
    }
    const count = requireBotCount(input.count);
    if (input.displayName && count !== 1) {
      throw new GameServerError("invalid_action", "A custom bot name can only be used when adding one bot", 400);
    }
    if (state.players.length + count > state.room.maxPlayers) {
      throw new GameServerError("room_full", "Room is full", 409);
    }

    const now = Date.now();
    const definition = getGameDefinition(state.room.gameId);
    if (definition.supportsBots === false) {
      throw new GameServerError("invalid_action", "This game does not support bots", 409);
    }
    const difficulty = normalizeBotDifficulty(input.difficulty);
    const firstBotNumber = state.players.filter(isBotPlayer).length + 1;
    for (let index = 0; index < count; index += 1) {
      const player: PlayerSeat = {
        playerId: createId("bot"),
        displayName: input.displayName?.trim() || `Bot ${firstBotNumber + index}`,
        seat: state.players.length,
        connected: true,
        ready: true,
        joinedAt: now,
        kind: "bot",
        botDifficulty: difficulty
      };
      state.players.push(player);
      state.playerStates[player.playerId] = definition.initialPlayerState(player, { room: state.room, now, stageState: state.stageState });
    }
    delete state.emptySince;
    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleRoomTimers(state, definition, now);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async removeBot(input: RemoveBotInput): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.room.hostPlayerId !== input.hostPlayerId) {
      throw new GameServerError("forbidden", "Only the host can remove bot players", 403);
    }
    if (state.phase !== "waiting" && !state.activeInterruption) {
      throw new GameServerError("invalid_room_phase", "Bot players can only be removed before a game starts or while restarting", 409);
    }

    const playerIndex = state.players.findIndex((candidate) => candidate.playerId === input.botPlayerId);
    const player = playerIndex >= 0 ? state.players[playerIndex] : undefined;
    if (!player || !isBotPlayer(player)) {
      throw new GameServerError("player_not_found", "Bot player is not in this room", 404);
    }

    const now = Date.now();
    const definition = getGameDefinition(state.room.gameId);
    state.players.splice(playerIndex, 1);
    delete state.playerStates[input.botPlayerId];
    this.resetSeats(state.players);
    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleRoomTimers(state, definition, now);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async startGame(playerId: string): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.room.hostPlayerId !== playerId) {
      throw new GameServerError("forbidden", "Only the host can start the game", 403);
    }
    if (state.phase !== "waiting") {
      throw new GameServerError("invalid_room_phase", "Room is not waiting", 409);
    }
    if (state.players.length < state.room.minPlayers) {
      throw new GameServerError("not_enough_players", "Not enough players to start", 409);
    }
    const requiredReadyPlayers = state.players.filter((candidate) => candidate.playerId !== state.room.hostPlayerId && !isBotPlayer(candidate));
    if (!requiredReadyPlayers.every((candidate) => candidate.ready)) {
      throw new GameServerError("players_not_ready", "All non-host human players must be ready before starting", 409);
    }

    const now = Date.now();
    const definition = getGameDefinition(state.room.gameId);
    this.resetGameState(state, definition, now);
    state.phase = "active";
    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleRoomTimers(state, definition, now);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async restartGame(playerId: string): Promise<RoomSummary> {
    const state = this.requireState();
    if (!state.activeInterruption) {
      throw new GameServerError("invalid_room_phase", "No interrupted game is waiting for restart", 409);
    }
    if (state.room.hostPlayerId !== playerId) {
      throw new GameServerError("forbidden", "Only the host can restart the interrupted game", 403);
    }
    if (state.players.length < state.room.minPlayers) {
      throw new GameServerError("not_enough_players", "Not enough players to restart", 409);
    }

    const now = Date.now();
    const definition = getGameDefinition(state.room.gameId);
    this.resetGameState(state, definition, now);
    state.phase = "active";
    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleRoomTimers(state, definition, now);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async requestPlayAgain(playerId: string): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.phase !== "finished") {
      throw new GameServerError("invalid_room_phase", "Play again can only be requested after a game finishes", 409);
    }
    if (!state.players.some((player) => player.playerId === playerId)) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }

    const now = Date.now();
    state.rematchRequests = { ...(state.rematchRequests ?? {}), [playerId]: now };
    for (const bot of state.players.filter(isBotPlayer)) {
      state.rematchRequests[bot.playerId] = now;
    }
    const everyoneRequested =
      state.players.length >= state.room.minPlayers &&
      state.players.filter((player) => !isBotPlayer(player)).every((player) => state.rematchRequests?.[player.playerId]);
    if (everyoneRequested) {
      const definition = getGameDefinition(state.room.gameId);
      this.resetGameState(state, definition, now);
      state.phase = "active";
      state.updatedAt = now;
      state.version += 1;
      this.saveState(state);
      await this.persistRoomIndex(state);
      await this.rescheduleRoomTimers(state, definition, now);
      this.broadcastSnapshots(state);
      return this.toSummary(state);
    }

    state.updatedAt = now;
    state.version += 1;
    this.saveState(state);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async leaveFinishedGame(playerId: string): Promise<RoomSummary> {
    const state = this.requireState();
    if (state.phase !== "finished") {
      throw new GameServerError("invalid_room_phase", "Finished game leave can only be used after a game finishes", 409);
    }
    const playerIndex = state.players.findIndex((player) => player.playerId === playerId);
    if (playerIndex < 0) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }

    const now = Date.now();
    state.players.splice(playerIndex, 1);
    delete state.playerStates[playerId];
    const hostLeft = state.room.hostPlayerId === playerId;
    this.resetSeats(state.players);
    if (hostLeft) {
      const nextHost = nextHumanHost(state.players);
      if (nextHost) {
        state.room.hostPlayerId = nextHost.playerId;
      } else {
        delete state.room.hostPlayerId;
      }
    }
    const hasHumanPlayers = state.players.some((candidate) => !isBotPlayer(candidate));
    if (state.players.length === 0 || !hasHumanPlayers) {
      state.phase = "closed";
      state.closedAt = now;
      state.emptySince = now;
      state.updatedAt = now;
      state.version += 1;
      this.saveState(state);
      await this.persistRoomIndex(state);
      await this.rescheduleTimers([]);
      this.broadcastSnapshots(state);
      return this.toSummary(state);
    }

    const definition = getGameDefinition(state.room.gameId);
    this.resetGameState(state, definition, now);
    state.phase = "waiting";
    state.updatedAt = now;
    state.version += 1;
    if (state.players.length === 0) {
      state.emptySince = now;
    } else {
      delete state.emptySince;
    }
    this.saveState(state);
    await this.persistRoomIndex(state);
    await this.rescheduleTimers([]);
    this.broadcastSnapshots(state);
    return this.toSummary(state);
  }

  async getSummary(): Promise<RoomSummary> {
    return this.toSummary(this.requireState());
  }

  async getSnapshot(playerId: string): Promise<SnapshotPayload> {
    const state = this.requireState();
    return this.createSnapshot(state, playerId);
  }

  async cleanupIfStale(input: CleanupStaleRoomInput = {}): Promise<CleanupStaleRoomResult> {
    const state = this.loadState();
    if (!state) {
      return { cleaned: true, reason: "missing_state" };
    }
    if (state.phase === "closed") {
      return { cleaned: false, reason: "already_closed", summary: this.toSummary(state) };
    }
    const definition = getGameDefinition(state.room.gameId);
    if (state.room.fixed || definition.persistentWorld) {
      return { cleaned: false, reason: "persistent_room", summary: this.toSummary(state) };
    }

    const now = input.now ?? Date.now();
    const waitingIdleMs = input.waitingIdleMs ?? 5 * 60 * 1000;
    const activeIdleMs = input.activeIdleMs ?? 30 * 60 * 1000;
    const requiredIdleMs = state.phase === "active" || state.phase === "finished" ? activeIdleMs : waitingIdleMs;
    const hasLiveSockets = this.ctx.getWebSockets().some((ws) => ws.readyState === WebSocket.OPEN);
    if (hasLiveSockets) {
      return { cleaned: false, reason: "connected_clients", summary: this.toSummary(state) };
    }
    const staleSince = state.emptySince ?? state.updatedAt;
    if (now - staleSince < requiredIdleMs) {
      return { cleaned: false, reason: "not_idle", summary: this.toSummary(state) };
    }

    state.phase = "closed";
    state.closedAt = now;
    state.updatedAt = now;
    state.version += 1;
    for (const player of state.players) {
      player.connected = false;
      player.ready = false;
    }
    this.saveState(state);
    await this.clearAllTimers();
    await this.persistAbandonedRoom(state, "stale_no_connections");
    return { cleaned: true, reason: "stale_no_connections", summary: this.toSummary(state) };
  }

  async submitAction(action: ClientGameAction): Promise<ActionAck> {
    // Client messages are parsed without a schema, so check the envelope here
    // once instead of making every game defend against a null or array payload.
    if (typeof action.type !== "string" || !isPlainObject(action.payload)) {
      throw new GameServerError("invalid_action", "Action needs a type and an object payload", 400);
    }
    const state = this.requireState();
    const processed = this.ctx.storage.sql
      .exec<ProcessedActionRow>(
        "SELECT ack_json FROM processed_actions WHERE player_id = ? AND client_action_id = ?",
        action.playerId,
        action.clientActionId
      )
      .toArray()[0];
    if (processed) {
      return JSON.parse(processed.ack_json) as ActionAck;
    }

    const definition = getGameDefinition(state.room.gameId);
    const isPersistentWorld = Boolean(definition.persistentWorld);

    if (!isPersistentWorld && action.expectedVersion !== state.version) {
      throw new GameServerError("stale_action", "Action expectedVersion does not match room version", 409, {
        expectedVersion: action.expectedVersion,
        currentVersion: state.version
      });
    }

    const player = state.players.find((candidate) => candidate.playerId === action.playerId);
    if (!player) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }
    if (state.phase !== "active") {
      throw new GameServerError("invalid_action", "Room is not active", 409);
    }
    if (state.activeInterruption) {
      throw new GameServerError("game_interrupted", "Game is waiting for the host to restart after a player left", 409);
    }

    const now = Date.now();
    const validation = definition.validateAction({ state: cloneState(state), now }, action);
    if (!validation.ok) {
      throw new GameServerError(
        validation.code === "invalid_turn" ? "invalid_turn" : "invalid_action",
        validation.message,
        409
      );
    }

    const applied = definition.applyAction({ state: cloneState(state), now }, action);
    applied.state.version = state.version + 1;
    applied.state.updatedAt = now;
    this.saveState(applied.state);
    for (const event of applied.events) {
      this.insertEvent(applied.state.version, event);
    }
    await this.rescheduleRoomTimers(applied.state, definition, now);
    if (applied.state.phase === "closed") {
      await this.persistClosedRoom(applied.state, applied.events);
    }
    if (applied.state.phase === "finished") {
      await this.persistFinishedResult(applied.state, applied.events);
      await this.persistRoomIndex(applied.state);
    }
    const profileIdsToPersist = new Set<string>();
    if (isPersistentWorld) {
      for (const ev of applied.events) {
        if (ev.payload?.persistProfile === true) {
          profileIdsToPersist.add(action.playerId);
        }
        if (Array.isArray(ev.payload?.persistPlayerIds)) {
          for (const pid of ev.payload.persistPlayerIds) {
            if (typeof pid === "string") profileIdsToPersist.add(pid);
          }
        }
      }
      for (const pid of profileIdsToPersist) {
        const seat = applied.state.players.find((candidate) => candidate.playerId === pid);
        await this.persistPlayerProfile(applied.state, definition, pid, seat?.displayName);
      }
    }

    const ack: ActionAck = { version: applied.state.version, events: applied.events };
    this.ctx.storage.sql.exec(
      "INSERT INTO processed_actions (player_id, client_action_id, ack_json, created_at) VALUES (?, ?, ?, ?)",
      action.playerId,
      action.clientActionId,
      JSON.stringify(ack),
      now
    );
    if (isPersistentWorld && applied.state.version % 40 === 0) {
      this.prunePersistentWorldLogs(now);
    }
    this.deliverEvents(applied.state, applied.events, definition);
    if (isPersistentWorld) {
      const snapshotTargets = new Set<string>([action.playerId, ...profileIdsToPersist]);
      for (const pid of snapshotTargets) {
        this.broadcastToPlayer(pid, this.message(applied.state, "snapshot", this.createSnapshot(applied.state, pid)));
      }
    } else {
      this.broadcastSnapshots(applied.state);
    }
    return ack;
  }

  sendGameSignal(playerId: string, signal: GameAction): void {
    const state = this.requireState();
    const definition = getGameDefinition(state.room.gameId);
    const isPersistentWorld = Boolean(definition.persistentWorld);
    if (state.phase !== "active" || state.activeInterruption || !state.players.some((player) => player.playerId === playerId)) {
      if (isPersistentWorld) return;
      throw new GameServerError("invalid_action", "Game suggestions are unavailable", 409);
    }
    if (!signal || typeof signal.type !== "string" || !signal.payload || typeof signal.payload !== "object" || Array.isArray(signal.payload) || JSON.stringify(signal).length > 2048) {
      if (isPersistentWorld) return;
      throw new GameServerError("bad_request", "Invalid game suggestion", 400);
    }
    const now = Date.now();
    const team = isPersistentWorld ? undefined : requirePlayerTeam(state, definition, playerId);
    const result = definition.handleSignal?.({ state: cloneState(state), now }, playerId, signal);
    if (!result) {
      if (isPersistentWorld) return; // Silently drop stale/no-op signals (e.g. pose while dead or in menu)
      throw new GameServerError("invalid_action", "This suggestion is no longer valid", 409);
    }
    if (!isPersistentWorld && (result.recipientPlayerIds.length === 0 || result.recipientPlayerIds.some((id) => !team!.playerIds.includes(id)))) {
      throw new GameServerError("invalid_action", "This suggestion is no longer valid", 409);
    }
    const minIntervalMs = isPersistentWorld ? 50 : 500;
    const previous = this.ctx.storage.sql.exec<{ sent_at: number }>("SELECT sent_at FROM signal_limits WHERE player_id = ?", playerId).toArray()[0];
    if (previous && now - previous.sent_at < minIntervalMs) {
      if (isPersistentWorld) return; // Drop excess high-frequency pose frames silently
      throw new GameServerError("invalid_action", "Please wait before sending another suggestion", 429);
    }
    this.ctx.storage.sql.exec("INSERT INTO signal_limits (player_id, sent_at) VALUES (?, ?) ON CONFLICT(player_id) DO UPDATE SET sent_at = excluded.sent_at", playerId, now);
    if (isPersistentWorld && (result.playerStatePatch || result.stageState)) {
      if (result.playerStatePatch) {
        const currentPs = state.playerStates[playerId] ?? {};
        state.playerStates[playerId] = { ...currentPs, ...result.playerStatePatch };
      }
      if (result.stageState) {
        state.stageState = result.stageState;
      }
      this.saveState(state);
    }
    // Transient signals are delivered only to adapter-approved recipients. They never
    // enter the public event log or advance the authoritative version sequence.
    const activePlayerSet = new Set(state.players.map((p) => p.playerId));
    for (const recipient of new Set(result.recipientPlayerIds)) {
      if (!activePlayerSet.has(recipient)) continue;
      this.broadcastToPlayer(recipient, this.message(state, "privateEvent", { event: {
        id: createId("evt"), type: result.type, visibility: "private", playerId: recipient,
        payload: result.payload, createdAt: now
      } }));
    }
  }

  async sendChat(input: ChatInput): Promise<ChatMessage> {
    const state = this.requireState();
    const player = state.players.find((candidate) => candidate.playerId === input.playerId);
    if (!player) {
      throw new GameServerError("player_not_found", "Player is not in this room", 404);
    }
    if (input.targetPlayerId && !state.players.some((candidate) => candidate.playerId === input.targetPlayerId)) {
      throw new GameServerError("player_not_found", "Target player is not in this room", 404);
    }

    if (input.channel !== undefined && input.channel !== "public" && input.channel !== "team") {
      throw new GameServerError("bad_request", "Unsupported chat channel", 400);
    }
    if (input.channel === "team" && input.targetPlayerId) {
      throw new GameServerError("bad_request", "Team chat cannot also target a player", 400);
    }
    const team = input.channel === "team" ? requirePlayerTeam(state, getGameDefinition(state.room.gameId), input.playerId) : undefined;
    if (team && (!input.expectedTeam || input.expectedTeam.teamId !== team.teamId ||
      !Array.isArray(input.expectedTeam.playerIds) ||
      JSON.stringify([...input.expectedTeam.playerIds].sort()) !== JSON.stringify([...team.playerIds].sort()))) {
      throw new GameServerError("invalid_action", "Your team has changed. Review the recipients and send again.", 409);
    }
    const now = Date.now();
    const message: ChatMessage = {
      id: createId("chat"),
      scope: "room",
      scopeId: state.room.roomId,
      visibility: team ? "team" : input.targetPlayerId ? "private" : "public",
      ...(team ? { teamId: team.teamId } : {}),
      playerId: input.playerId,
      ...(player.displayName ? { displayName: player.displayName } : {}),
      ...(input.targetPlayerId ? { targetPlayerId: input.targetPlayerId } : {}),
      body: normalizeChatBody(input.body),
      createdAt: now
    };
    this.insertChat(message, team?.playerIds);
    this.deliverChat(state, message, team?.playerIds);
    return message;
  }

  async trySubmitAction(action: ClientGameAction): Promise<ActionResultEnvelope> {
    try {
      return { ok: true, ack: await this.submitAction(action) };
    } catch (error) {
      if (error instanceof GameServerError) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            status: error.status,
            ...(error.details === undefined ? {} : { details: error.details })
          }
        };
      }
      throw error;
    }
  }

  async tryJoin(input: JoinRoomInput): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.join(input) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryStartGame(playerId: string): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.startGame(playerId) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryRestartGame(playerId: string): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.restartGame(playerId) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryRequestPlayAgain(playerId: string): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.requestPlayAgain(playerId) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryLeaveFinishedGame(playerId: string): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.leaveFinishedGame(playerId) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryTransferHost(playerId: string, targetPlayerId: string): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.transferHost(playerId, targetPlayerId) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryAddBot(input: AddBotInput): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.addBot(input) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async tryRemoveBot(input: RemoveBotInput): Promise<RoomCommandResultEnvelope> {
    try {
      return { ok: true, summary: await this.removeBot(input) };
    } catch (error) {
      return this.toCommandError(error);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return Response.json({ error: "Expected WebSocket upgrade" }, { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const url = new URL(request.url);
    const playerId = url.searchParams.get("playerId") ?? undefined;
    const displayName = url.searchParams.get("displayName") ?? undefined;
    server.serializeAttachment((playerId ? { playerId, ...(displayName ? { displayName } : {}) } : {}) satisfies SocketAttachment);
    this.ctx.acceptWebSocket(server, playerId ? [`player:${playerId}`] : undefined);
    if (playerId) {
      const state = this.loadState();
      if (state) {
        this.sendToSocket(server, this.message(state, "snapshot", this.createSnapshot(state, playerId)));
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    try {
      const message = decodeClientMessage(raw);
      await this.handleClientMessage(ws, message);
    } catch (error) {
      const state = this.loadState();
      const roomId = state?.room.roomId ?? "unknown";
      const version = state?.version ?? 0;
      if (error instanceof GameServerError && error.code === "stale_action" && state) {
        const attachment = ws.deserializeAttachment() as SocketAttachment | undefined;
        if (attachment?.playerId && state.players.some((candidate) => candidate.playerId === attachment.playerId)) {
          this.sendToSocket(ws, this.message(state, "snapshot", this.createSnapshot(state, attachment.playerId)));
        }
      }
      this.sendToSocket(ws, {
        type: "error",
        roomId,
        version,
        serverTime: Date.now(),
        payload:
          error instanceof GameServerError
            ? {
                code: error.code,
                message: error.message,
                ...(error.details === undefined ? {} : { details: error.details })
              }
            : { code: "bad_request", message: error instanceof Error ? error.message : "Bad request" }
      });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    const attachment = ws.deserializeAttachment() as SocketAttachment | undefined;
    if (attachment?.playerId) {
      const activeSibling = this.getPlayerSockets(attachment.playerId).some(
        (candidate) => candidate !== ws && candidate.readyState === WebSocket.OPEN
      );
      if (activeSibling) {
        return;
      }
      await this.scheduleDisconnect(attachment.playerId);
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const attachment = ws.deserializeAttachment() as SocketAttachment | undefined;
    if (attachment?.playerId) {
      const activeSibling = this.getPlayerSockets(attachment.playerId).some(
        (candidate) => candidate !== ws && candidate.readyState === WebSocket.OPEN
      );
      if (activeSibling) {
        return;
      }
      await this.scheduleDisconnect(attachment.playerId);
    }
  }

  async alarm(): Promise<void> {
    let state = this.loadState();
    if (!state) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<TimerRow>("SELECT id, kind, run_at, payload_json FROM timers WHERE run_at <= ? ORDER BY run_at ASC", now)
      .toArray();
    for (const timer of due) {
      if (timer.kind === "room_cleanup" && state.phase === "closed") {
        this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
      }
      if (timer.kind === "bot_turn" && state.phase === "active") {
        await this.handleBotTurnTimer(state, timer, now);
        state = this.loadState() ?? state;
      }
      if (timer.kind === "turn_timeout" && state.phase === "active") {
        const definition = getGameDefinition(state.room.gameId);
        const timerIntent: TimerIntent = {
          id: timer.id,
          kind: timer.kind,
          runAt: timer.run_at,
          payload: timer.payload_json ? JSON.parse(timer.payload_json) : {}
        };
        if (definition.applyTimer) {
          const applied = definition.applyTimer({ state: cloneState(state), now }, timerIntent);
          applied.state.version = state.version + 1;
          applied.state.updatedAt = now;
          this.saveState(applied.state);
          for (const event of applied.events) {
            this.insertEvent(applied.state.version, event);
          }
          await this.rescheduleRoomTimers(applied.state, definition, now);
          if (applied.state.phase === "closed") {
            await this.persistClosedRoom(applied.state, applied.events);
          }
          if (applied.state.phase === "finished") {
            await this.persistFinishedResult(applied.state, applied.events);
            await this.persistRoomIndex(applied.state);
          }
          this.deliverEvents(applied.state, applied.events, definition);
          if (!definition.persistentWorld) {
            this.broadcastSnapshots(applied.state);
          }
          state = applied.state;
        } else {
          const event: GameEvent = {
            id: createId("evt"),
            type: "turn.timeout",
            visibility: "system",
            payload: timerIntent.payload ?? {},
            createdAt: now
          };
          this.insertEvent(state.version, event);
          this.deliverEvents(state, [event]);
          this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
        }
      }
      if (timer.kind === "disconnect_grace") {
        this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
        const payload = timer.payload_json ? (JSON.parse(timer.payload_json) as { playerId?: unknown }) : {};
        if (typeof payload.playerId === "string") {
          await this.confirmDisconnect(payload.playerId);
        }
      }
    }
    await this.scheduleNextAlarm();
  }

  private async handleClientMessage(ws: WebSocket, message: ClientMessage): Promise<void> {
    const state = this.requireState();
    if (message.type === "ping") {
      this.sendToSocket(ws, this.message(state, "pong", message.nonce ? { nonce: message.nonce } : {}));
      return;
    }
    if (message.type === "hello" || message.type === "joinRoom") {
      const wasBoundToPlayer = Boolean((ws.deserializeAttachment() as SocketAttachment | undefined)?.playerId);
      const requestedPlayerId = this.bindSocketPlayer(ws, message.playerId, message.displayName);
      ws.serializeAttachment({
        playerId: requestedPlayerId,
        ...(message.displayName ? { displayName: message.displayName } : {})
      } satisfies SocketAttachment);
      await this.join({
        playerId: requestedPlayerId,
        ...(message.displayName ? { displayName: message.displayName } : {})
      });
      const latest = this.requireState();
      if (!wasBoundToPlayer) {
        this.sendToSocket(ws, this.message(latest, "snapshot", this.createSnapshot(latest, requestedPlayerId)));
      }
      this.sendToSocket(ws, this.message(latest, "ack", { command: message.type }));
      return;
    }
    if (message.type === "chat") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const chat = await this.sendChat({
        playerId,
        body: message.body,
        ...(message.channel === undefined ? {} : { channel: message.channel }),
        ...(message.expectedTeam === undefined ? {} : { expectedTeam: message.expectedTeam }),
        ...(message.targetPlayerId ? { targetPlayerId: message.targetPlayerId } : {})
      });
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "chat", result: { chatId: chat.id } }));
      return;
    }
    if (message.type === "gameSignal") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      this.sendGameSignal(playerId, message.signal);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "gameSignal" }));
      return;
    }
    if (message.type === "ready") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.setReady(playerId, message.ready);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "ready", result: { summary } }));
      return;
    }
    if (message.type === "transferHost") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.transferHost(playerId, message.targetPlayerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "transferHost", result: { summary } }));
      return;
    }
    if (message.type === "addBot") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.addBot({
        hostPlayerId: playerId,
        difficulty: normalizeBotDifficulty(message.difficulty),
        ...(message.count === undefined ? {} : { count: message.count }),
        ...(message.displayName ? { displayName: message.displayName } : {})
      });
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "addBot", result: { summary } }));
      return;
    }
    if (message.type === "removeBot") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.removeBot({ hostPlayerId: playerId, botPlayerId: message.botPlayerId });
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "removeBot", result: { summary } }));
      return;
    }
    if (message.type === "startGame") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.startGame(playerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "startGame", result: { summary } }));
      return;
    }
    if (message.type === "restartGame") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.restartGame(playerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "restartGame", result: { summary } }));
      return;
    }
    if (message.type === "playAgain") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.requestPlayAgain(playerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "playAgain", result: { summary } }));
      return;
    }
    if (message.type === "leaveFinishedGame") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const summary = await this.leaveFinishedGame(playerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "leaveFinishedGame", result: { summary } }));
      return;
    }
    if (message.type === "leaveRoom") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      await this.leave(playerId);
      this.sendToSocket(ws, this.message(this.requireState(), "ack", { command: "leaveRoom" }));
      return;
    }
    if (message.type === "action") {
      const playerId = this.requireSocketPlayer(ws, message.playerId);
      const ack = await this.submitAction({
        playerId,
        clientActionId: message.clientActionId,
        expectedVersion: message.expectedVersion,
        type: message.action.type,
        payload: message.action.payload
      });
      this.sendToSocket(
        ws,
        this.message(this.requireState(), "ack", {
          command: "action",
          clientActionId: message.clientActionId,
          result: { version: ack.version }
        })
      );
    }
  }

  private migrate(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS team_chat_audiences (
        chat_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        recipient_player_ids_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signal_limits (
        player_id TEXT PRIMARY KEY,
        sent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processed_actions (
        player_id TEXT NOT NULL,
        client_action_id TEXT NOT NULL,
        ack_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (player_id, client_action_id)
      );
      CREATE TABLE IF NOT EXISTS event_log (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS timers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        run_at INTEGER NOT NULL,
        payload_json TEXT
      );
      CREATE TABLE IF NOT EXISTS chat_log (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        visibility TEXT NOT NULL,
        player_id TEXT NOT NULL,
        display_name TEXT,
        target_player_id TEXT,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timers_run_at ON timers (run_at);
      CREATE INDEX IF NOT EXISTS idx_chat_log_created_at ON chat_log (created_at);
    `);
  }

  private loadState(): RoomState | null {
    const row = this.ctx.storage.sql.exec<RoomStateRow>("SELECT id, state_json FROM room_state WHERE id = 1").toArray()[0];
    if (!row) return null;
    const state = JSON.parse(row.state_json) as RoomState;
    const stageState = normalizeLegacyStage(state);
    if (stageState !== state.stageState) {
      // Schema-only rewrite: no turn, version, event, or timer is advanced.
      state.stageState = stageState;
      this.saveState(state);
    }
    return state;
  }

  private requireState(): RoomState {
    const state = this.loadState();
    if (!state) {
      throw new GameServerError("room_not_found", "Room is not initialized", 404);
    }
    return state;
  }

  private saveState(state: RoomState): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO room_state (id, state_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json",
      JSON.stringify(state)
    );
  }

  private resetGameState(state: RoomState, definition = getGameDefinition(state.room.gameId), now = Date.now()): void {
    if (definition.modes) resolvePlayerLimits(definition, state.room);
    this.ctx.storage.sql.exec("DELETE FROM signal_limits");
    for (const player of state.players) {
      player.ready = false;
    }
    state.stageState = definition.initialStageState({ room: state.room, players: state.players, now });
    state.playerStates = Object.fromEntries(
      state.players.map((player) => [player.playerId, definition.initialPlayerState(player, { room: state.room, now, stageState: state.stageState })])
    );
    state.rematchRequests = {};
    delete state.activeInterruption;
    delete state.closedAt;
  }

  private resetSeats(players: PlayerSeat[]): void {
    players.forEach((player, index) => {
      player.seat = index;
    });
  }

  private insertEvent(version: number, event: GameEvent): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO event_log (id, version, event_json, created_at) VALUES (?, ?, ?, ?)",
      event.id,
      version,
      JSON.stringify(event),
      event.createdAt
    );
  }

  private insertChat(message: ChatMessage, teamRecipients?: string[]): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO chat_log (
        id, scope, scope_id, visibility, player_id, display_name, target_player_id, body, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      message.id,
      message.scope,
      message.scopeId,
      message.visibility,
      message.playerId,
      message.displayName ?? null,
      message.targetPlayerId ?? null,
      message.body,
      message.createdAt
    );
    if (message.visibility === "team" && message.teamId && teamRecipients) {
      this.ctx.storage.sql.exec("INSERT INTO team_chat_audiences (chat_id, team_id, recipient_player_ids_json) VALUES (?, ?, ?)", message.id, message.teamId, JSON.stringify(teamRecipients));
    }
  }

  private async handleBotTurnTimer(state: RoomState, timer: TimerRow, now: number): Promise<void> {
    const payload = timer.payload_json ? parseJsonRecord(timer.payload_json) : {};
    const playerId = typeof payload.playerId === "string" ? payload.playerId : undefined;
    const version = typeof payload.version === "number" ? payload.version : undefined;
    if (!playerId || version !== state.version || state.activeInterruption) {
      this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
      return;
    }

    const definition = getGameDefinition(state.room.gameId);
    const currentPlayerId = this.currentPlayerIdForBotTurn(state, definition, now);
    const player = state.players.find((candidate) => candidate.playerId === playerId);
    if (!player || !isBotPlayer(player) || currentPlayerId !== player.playerId || (!definition.getBotDecision && !definition.selectBotAction)) {
      this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
      return;
    }

    const difficulty = botDifficultyFor(player);
    const selected = await selectBotMove(this.env.AI, definition, {
      state: cloneState(state),
      now,
      player,
      difficulty
    });
    this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", timer.id);
    if (!selected) return;
    // While inference was pending the turn clock could expire. Leave its
    // existing timeout to advance the game, just as for an idle human seat.
    const submittedAt = Date.now();
    const expired = definition.nextTimers({ state, now: submittedAt })
      .some(intent => intent.kind === "turn_timeout" && intent.runAt <= submittedAt);
    if (expired) return;

    const action: ClientGameAction = {
      playerId: player.playerId,
      clientActionId: timer.id,
      expectedVersion: state.version,
      type: selected.type,
      payload: selected.payload
    };
    const result = await this.trySubmitAction(action);
    if (!result.ok) {
      console.warn("Bot action rejected", {
        roomId: state.room.roomId,
        gameId: state.room.gameId,
        playerId: player.playerId,
        code: result.error.code,
        message: result.error.message
      });
    }
  }

  private async rescheduleRoomTimers(state: RoomState, definition = getGameDefinition(state.room.gameId), now = Date.now()): Promise<void> {
    const timers = state.activeInterruption ? [] : definition.nextTimers({ state, now });
    await this.rescheduleTimers([...timers, ...this.nextBotTimers(state, definition, now)]);
  }

  private async rescheduleTimers(timers: TimerIntent[]): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM timers WHERE kind != 'disconnect_grace'");
    for (const timer of timers) {
      this.ctx.storage.sql.exec(
        "INSERT INTO timers (id, kind, run_at, payload_json) VALUES (?, ?, ?, ?)",
        timer.id,
        timer.kind,
        timer.runAt,
        timer.payload ? JSON.stringify(timer.payload) : null
      );
    }
    await this.scheduleNextAlarm();
  }

  private nextBotTimers(state: RoomState, definition = getGameDefinition(state.room.gameId), now = Date.now()): TimerIntent[] {
    if (state.phase !== "active" || state.activeInterruption || (!definition.getBotDecision && !definition.selectBotAction)) {
      return [];
    }
    const currentPlayerId = this.currentPlayerIdForBotTurn(state, definition, now);
    const player = currentPlayerId ? state.players.find((candidate) => candidate.playerId === currentPlayerId) : undefined;
    if (!player || !isBotPlayer(player)) {
      return [];
    }
    return [
      {
        id: botTurnTimerId(state.version, player.playerId),
        kind: "bot_turn",
        runAt: now + this.botTurnDelayMs(state, botDifficultyFor(player)),
        payload: { playerId: player.playerId, version: state.version }
      }
    ];
  }

  private currentPlayerIdForBotTurn(state: RoomState, definition = getGameDefinition(state.room.gameId), now = Date.now()): string | undefined {
    const publicView = definition.getPublicView({ state, now });
    const currentPlayerId = publicView.currentPlayerId;
    return typeof currentPlayerId === "string" ? currentPlayerId : undefined;
  }

  private botTurnDelayMs(state: RoomState, difficulty: BotDifficulty): number {
    return resolveBotTurnDelayMs(state.room.config.botTurnDelayMs, difficulty, this.env.ENVIRONMENT);
  }

  private async clearAllTimers(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM timers");
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ run_at: number | null }>("SELECT MIN(run_at) AS run_at FROM timers")
      .one();
    if (next.run_at) {
      await this.ctx.storage.setAlarm(next.run_at);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private createSnapshot(state: RoomState, playerId: string): SnapshotPayload {
    const definition = getGameDefinition(state.room.gameId);
    const context = { state, now: Date.now() };
    return {
      roomId: state.room.roomId,
      ...(state.room.roomName ? { roomName: state.room.roomName } : {}),
      ...(state.room.fixed ? { fixed: true } : {}),
      gameId: state.room.gameId,
      mode: state.room.mode,
      phase: state.phase,
      version: state.version,
      minPlayers: state.room.minPlayers,
      maxPlayers: state.room.maxPlayers,
      ...(definition.supportsBots === undefined ? {} : { supportsBots: definition.supportsBots }),
      ...(definition.persistentWorld === undefined ? {} : { persistentWorld: definition.persistentWorld }),
      ...(definition.getTeams ? { teams: roomTeams(state, definition) } : {}),
      ...(state.room.hostPlayerId ? { hostPlayerId: state.room.hostPlayerId } : {}),
      rematchRequests: Object.keys(state.rematchRequests ?? {}),
      ...(state.activeInterruption ? { activeInterruption: state.activeInterruption } : {}),
      players: state.players,
      publicView: definition.getPublicView(context, playerId),
      privateView: definition.getPrivateView(context, playerId)
    };
  }

  private toSummary(state: RoomState): RoomSummary {
    return {
      roomId: state.room.roomId,
      ...(state.room.roomName ? { roomName: state.room.roomName } : {}),
      ...(state.room.fixed ? { fixed: true } : {}),
      gameId: state.room.gameId,
      mode: state.room.mode,
      phase: state.phase,
      version: state.version,
      playerCount: state.players.length,
      readyCount: state.players.filter((player) => player.playerId !== state.room.hostPlayerId && player.ready).length,
      minPlayers: state.room.minPlayers,
      maxPlayers: state.room.maxPlayers,
      ...(state.room.hostPlayerId ? { hostPlayerId: state.room.hostPlayerId } : {}),
      ...(state.activeInterruption ? { activeInterruption: state.activeInterruption } : {})
    };
  }

  private message<TType extends ServerMessage["type"]>(
    state: RoomState,
    type: TType,
    payload: Extract<ServerMessage, { type: TType }>["payload"]
  ): Extract<ServerMessage, { type: TType }> {
    return {
      type,
      roomId: state.room.roomId,
      version: state.version,
      serverTime: Date.now(),
      payload
    } as Extract<ServerMessage, { type: TType }>;
  }

  private deliverEvents(state: RoomState, events: GameEvent[], definition = getGameDefinition(state.room.gameId)): void {
    const ctx = { state, now: Date.now() };
    for (const event of publicEvents(events)) {
      const msg = this.message(state, "event", { event });
      const recipients = definition.getBroadcastRecipients?.(ctx, event);
      if (recipients) {
        for (const playerId of new Set(recipients)) {
          this.broadcastToPlayer(playerId, msg);
        }
      } else {
        this.broadcast(msg);
      }
    }
    for (const player of state.players) {
      for (const event of privateEventsFor(events, player.playerId)) {
        this.broadcastToPlayer(player.playerId, this.message(state, "privateEvent", { event }));
      }
    }
  }

  /** Saved profile for a player about to join a persistent world for the first time, else null. */
  private async loadJoinProfile(playerId: string): Promise<JsonObject | null> {
    const state = this.requireState();
    if (state.players.some((player) => player.playerId === playerId)) return null;
    if (!getGameDefinition(state.room.gameId).persistentWorld) return null;
    const saved = await new D1Repository(this.env.DB).getPlayerProfile(state.room.gameId, playerId);
    return saved?.profile ?? null;
  }

  private async persistPlayerProfile(
    state: RoomState,
    definition: ReturnType<typeof getGameDefinition>,
    playerId: string,
    displayName?: string
  ): Promise<void> {
    if (!definition.extractPlayerProfile) return;
    const profile = definition.extractPlayerProfile({ state, now: Date.now() }, playerId);
    if (!profile) return;
    const repo = new D1Repository(this.env.DB);
    await repo.upsertPlayerProfile({
      gameId: state.room.gameId,
      playerId,
      ...(displayName ? { displayName } : {}),
      profile
    });
  }

  private prunePersistentWorldLogs(now: number): void {
    const cutoff = now - 60_000;
    this.ctx.storage.sql.exec("DELETE FROM processed_actions WHERE created_at < ?", cutoff);
    this.ctx.storage.sql.exec("DELETE FROM event_log WHERE created_at < ?", cutoff);
  }

  private deliverChat(state: RoomState, chat: ChatMessage, teamRecipients?: string[]): void {
    const message = this.message(state, "chat", { message: chat });
    if (chat.visibility === "team") {
      for (const playerId of teamRecipients ?? []) this.broadcastToPlayer(playerId, message);
      return;
    }
    if (chat.visibility === "public") {
      this.broadcast(message);
      return;
    }
    this.broadcastToPlayer(chat.playerId, message);
    if (chat.targetPlayerId && chat.targetPlayerId !== chat.playerId) {
      this.broadcastToPlayer(chat.targetPlayerId, message);
    }
  }

  private broadcastPresence(state: RoomState, playerId: string, connected: boolean): void {
    this.broadcast(this.message(state, "presence", { playerId, connected }));
  }

  private broadcastSnapshots(state: RoomState): void {
    for (const player of state.players) {
      for (const ws of this.getPlayerSockets(player.playerId)) {
        this.sendToSocket(ws, this.message(state, "snapshot", this.createSnapshot(state, player.playerId)));
      }
    }
  }

  private async persistRoomIndex(state: RoomState): Promise<void> {
    const repo = new D1Repository(this.env.DB);
    const status =
      state.phase === "closed"
        ? "closed"
        : state.activeInterruption
          ? state.players.length >= state.room.minPlayers
            ? "matching"
            : "open"
        : state.phase === "active" || state.phase === "finished"
          ? "active"
          : state.players.length >= state.room.minPlayers
            ? "matching"
            : "open";
    await repo.upsertRoom({
      roomId: state.room.roomId,
      ...(state.room.roomName ? { roomName: state.room.roomName } : {}),
      ...(state.room.fixed ? { isFixed: true } : {}),
      gameId: state.room.gameId,
      mode: state.room.mode,
      status,
      playerCount: state.players.length,
      minPlayers: state.room.minPlayers,
      maxPlayers: state.room.maxPlayers,
      doName: roomDoName(state.room.roomId),
      ...(state.closedAt ? { closedAt: new Date(state.closedAt).toISOString() } : {})
    });
  }

  private broadcast(message: ServerMessage): void {
    for (const ws of this.ctx.getWebSockets()) {
      this.sendToSocket(ws, message);
    }
  }

  private broadcastToPlayer(playerId: string, message: ServerMessage): void {
    for (const ws of this.getPlayerSockets(playerId)) {
      this.sendToSocket(ws, message);
    }
  }

  private async scheduleDisconnect(playerId: string, delayMs = this.disconnectGraceMs()): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO timers (id, kind, run_at, payload_json) VALUES (?, ?, ?, ?)",
      disconnectTimerId(playerId),
      "disconnect_grace",
      Date.now() + delayMs,
      JSON.stringify({ playerId })
    );
    await this.scheduleNextAlarm();
  }

  private async confirmDisconnect(playerId: string): Promise<void> {
    const activeSibling = this.getPlayerSockets(playerId).some((candidate) => candidate.readyState === WebSocket.OPEN);
    if (activeSibling) {
      return;
    }
    const state = this.loadState();
    if (!state || !state.players.some((player) => player.playerId === playerId && player.connected)) {
      return;
    }
    await this.leave(playerId);
  }

  private clearDisconnectTimer(playerId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM timers WHERE id = ?", disconnectTimerId(playerId));
  }

  private disconnectGraceMs(): number {
    return this.env.ENVIRONMENT === "test" ? 100 : 10_000;
  }

  private bindSocketPlayer(ws: WebSocket, playerId: string, displayName?: string): string {
    const attachment = ws.deserializeAttachment() as SocketAttachment | undefined;
    if (attachment?.playerId && attachment.playerId !== playerId) {
      throw new GameServerError("forbidden", "Socket player does not match message player", 403);
    }
    ws.serializeAttachment({ playerId, ...(displayName ? { displayName } : {}) } satisfies SocketAttachment);
    return playerId;
  }

  private requireSocketPlayer(ws: WebSocket, messagePlayerId?: string): string {
    const attachment = ws.deserializeAttachment() as SocketAttachment | undefined;
    const playerId = attachment?.playerId;
    if (!playerId) {
      throw new GameServerError("forbidden", "Socket is not bound to a player", 403);
    }
    if (messagePlayerId && messagePlayerId !== playerId) {
      throw new GameServerError("forbidden", "Socket player does not match message player", 403);
    }
    return playerId;
  }

  private getPlayerSockets(playerId: string): WebSocket[] {
    const sockets: WebSocket[] = [];
    const seen = new Set<WebSocket>();
    const addSocket = (socket: WebSocket): void => {
      if (!seen.has(socket)) {
        seen.add(socket);
        sockets.push(socket);
      }
    };

    for (const socket of this.ctx.getWebSockets(`player:${playerId}`)) {
      addSocket(socket);
    }
    for (const socket of this.ctx.getWebSockets()) {
      if (seen.has(socket)) continue;
      const attachment = socket.deserializeAttachment() as SocketAttachment | undefined;
      if (attachment?.playerId === playerId) {
        addSocket(socket);
      }
    }
    return sockets;
  }

  private toCommandError(error: unknown): RoomCommandResultEnvelope {
    if (error instanceof GameServerError) {
      return {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          status: error.status,
          ...(error.details === undefined ? {} : { details: error.details })
        }
      };
    }
    throw error;
  }

  private sendToSocket(ws: WebSocket, message: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeServerMessage(message));
    }
  }

  private async persistClosedRoom(state: RoomState, events: GameEvent[]): Promise<void> {
    const repo = new D1Repository(this.env.DB);
    const closedAt = new Date(state.closedAt ?? Date.now()).toISOString();
    await repo.upsertRoom({
      roomId: state.room.roomId,
      gameId: state.room.gameId,
      mode: state.room.mode,
      status: "closed",
      playerCount: state.players.length,
      minPlayers: state.room.minPlayers,
      maxPlayers: state.room.maxPlayers,
      doName: roomDoName(state.room.roomId),
      closedAt
    });
    const winnerPlayerId = findWinnerPlayerId(events);
    await repo.insertMatchResult({
      roomId: state.room.roomId,
      gameId: state.room.gameId,
      mode: state.room.mode,
      status: "closed",
      winnerPlayerId,
      result: {
        version: state.version,
        winnerPlayerId,
        closedAt
      }
    });
  }

  private async persistFinishedResult(state: RoomState, events: GameEvent[]): Promise<void> {
    const repo = new D1Repository(this.env.DB);
    const finishedAt = new Date(state.updatedAt).toISOString();
    const winnerPlayerId = findWinnerPlayerId(events);
    const teamResult = findTeamResult(state, events);
    await repo.insertMatchResult({
      roomId: state.room.roomId,
      gameId: state.room.gameId,
      mode: state.room.mode,
      status: "finished",
      winnerPlayerId,
      result: {
        version: state.version,
        winnerPlayerId,
        ...teamResult,
        finishedAt
      }
    });
  }

  private async persistAbandonedRoom(state: RoomState, reason: string): Promise<void> {
    const repo = new D1Repository(this.env.DB);
    const closedAt = new Date(state.closedAt ?? Date.now()).toISOString();
    await repo.upsertRoom({
      roomId: state.room.roomId,
      gameId: state.room.gameId,
      mode: state.room.mode,
      status: "closed",
      playerCount: state.players.length,
      minPlayers: state.room.minPlayers,
      maxPlayers: state.room.maxPlayers,
      doName: roomDoName(state.room.roomId),
      closedAt
    });
    await repo.insertMatchResult({
      roomId: state.room.roomId,
      gameId: state.room.gameId,
      mode: state.room.mode,
      status: "abandoned",
      winnerPlayerId: null,
      result: {
        version: state.version,
        reason,
        closedAt
      }
    });
  }
}

const botDifficulties = new Set<BotDifficulty>(["low", "medium", "high"]);
const minimumBotTurnDelayMs = 500;

export function resolveBotTurnDelayMs(configured: unknown, difficulty: BotDifficulty, environment?: string): number {
  const configuredDelay = typeof configured === "number" && Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : undefined;
  if (environment === "test") {
    return configuredDelay ?? 0;
  }
  if (configuredDelay !== undefined) {
    return Math.max(minimumBotTurnDelayMs, configuredDelay);
  }
  if (difficulty === "high") {
    return 800;
  }
  if (difficulty === "medium") {
    return 1_100;
  }
  return 1_600;
}

function normalizeBotDifficulty(value: unknown): BotDifficulty {
  return typeof value === "string" && botDifficulties.has(value as BotDifficulty) ? (value as BotDifficulty) : "medium";
}

function requireBotCount(value: unknown): number {
  const count = value === undefined ? 1 : value;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
    throw new GameServerError("invalid_action", "Bot count must be a positive integer", 400);
  }
  return count;
}

function isBotPlayer(player: PlayerSeat): boolean {
  return player.kind === "bot" || player.botDifficulty !== undefined;
}

function botDifficultyFor(player: PlayerSeat): BotDifficulty {
  return normalizeBotDifficulty(player.botDifficulty);
}

function nextHumanHost(players: PlayerSeat[]): PlayerSeat | undefined {
  return players.find((candidate) => !isBotPlayer(candidate) && candidate.connected) ?? players.find((candidate) => !isBotPlayer(candidate));
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function botTurnTimerId(version: number, playerId: string): string {
  return `bot-turn:${version}:${playerId}`;
}

function parseJsonRecord(raw: string): JsonObject {
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    return {};
  }
}

function findTeamResult(state: RoomState, events: GameEvent[]): JsonObject {
  const teams = roomTeams(state, getGameDefinition(state.room.gameId));
  for (const event of events) {
    const team = teams.find((candidate) => candidate.teamId === event.payload.winnerTeamId && candidate.playerIds.length > 1);
    if (team) return {
      winnerTeamId: team.teamId,
      winnerPlayerIds: [...team.playerIds],
      ...(typeof event.payload.matchId === "string" ? { matchId: event.payload.matchId } : {})
    };
  }
  return {};
}

function findWinnerPlayerId(events: GameEvent[]): string | null {
  for (const event of events) {
    const winnerPlayerId = event.payload.winnerPlayerId;
    if (typeof winnerPlayerId === "string") {
      return winnerPlayerId;
    }
  }
  return null;
}

function disconnectTimerId(playerId: string): string {
  return `disconnect:${playerId}`;
}
