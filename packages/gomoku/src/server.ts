import type {
  ActionResult,
  BotDecision,
  BotGameContext,
  ClientGameAction,
  GameAction,
  GameContext,
  GameEvent,
  JsonObject,
  PlayerSeat,
  RoomState,
  ServerGamePlugin,
  TimerIntent,
  ValidationResult
} from "@bighouse/game-sdk/server";
import { createGameEventId, defineGameDefinition } from "@bighouse/game-sdk/server";
import { GomokuSearch } from "./bot-search";
import { gomokuTactics } from "./bot-tactics";
import { baseGameMetadata } from "./metadata";
import {
  BOARD_SIZE,
  emptyBoard,
  hasLegalPlacement,
  isOnBoard,
  makesFive,
  placementProblem,
  type Board,
  type GomokuStatus,
  type Point,
  type Stone
} from "./rules";

type GomokuStageState = {
  board: Board;
  moveCount: number;
  lastMove?: Point & { playerId: string; stone: Stone };
  status: GomokuStatus;
};

/** Time a player has to place a stone before the turn passes to the opponent. */
const TURN_MS = 30_000;
const TURN_TIMER_ID = "turn-timeout";

export const gameMetadata = baseGameMetadata;

/** Convert the flat stage stored before the turn/status refactor. */
export function normalizeLegacyGomokuStage(stageState: JsonObject, room: RoomState): JsonObject {
  if (stageState.status || !Array.isArray(stageState.board)) return stageState;

  const { boardSize: _boardSize, currentPlayerId, turnDeadline, winnerPlayerId, ...rest } = stageState;
  const playerId = typeof currentPlayerId === "string" ? currentPlayerId : room.players[0]?.playerId;
  const savedDeadline = typeof turnDeadline === "number" && Number.isFinite(turnDeadline) ? turnDeadline : null;
  let status: GomokuStatus = { kind: "idle" };
  if (typeof winnerPlayerId === "string" && winnerPlayerId) {
    status = { kind: "won", winnerPlayerId };
  } else if (playerId && (savedDeadline !== null || room.phase === "active")) {
    // A legacy opening had neither a deadline nor an alarm until the first move.
    status = { kind: "playing", playerId, deadline: savedDeadline };
  }
  return { ...rest, status };
}

export const gomokuDefinition = defineGameDefinition(gameMetadata, {
  initialStageState({ players, now }): JsonObject {
    const first = players[0];
    return {
      board: emptyBoard(),
      moveCount: 0,
      status: first ? { kind: "playing", playerId: first.playerId, deadline: now + TURN_MS } : { kind: "idle" }
    } satisfies GomokuStageState as unknown as JsonObject;
  },

  initialPlayerState(player: PlayerSeat): JsonObject {
    return { stone: player.seat === 0 ? "black" : "white" };
  },

  validateAction(context: GameContext, action: ClientGameAction): ValidationResult {
    if (action.type !== "placeStone") {
      return { ok: false, code: "invalid_action", message: "Unsupported gomoku action" };
    }
    const stage = gomokuStage(context.state);
    if (stage.status.kind !== "playing") {
      return { ok: false, code: "invalid_action", message: "Game is not in progress" };
    }
    if (action.playerId !== stage.status.playerId) {
      return { ok: false, code: "invalid_turn", message: "It is not this player's turn" };
    }
    const point = parsePoint(action.payload);
    if (!point) {
      return { ok: false, code: "invalid_action", message: "Move is outside the board" };
    }
    switch (placementProblem(stage.board, point.x, point.y, stoneOf(context.state, action.playerId))) {
      case "outside":
        return { ok: false, code: "invalid_action", message: "Move is outside the board" };
      case "occupied":
        return { ok: false, code: "invalid_action", message: "Cell is already occupied" };
      case "double-three":
        return { ok: false, code: "invalid_action", message: "Move violates double-three rule" };
      case null:
        return { ok: true };
    }
  },

  applyAction(context: GameContext, action: ClientGameAction): ActionResult {
    const state = context.state;
    const stage = gomokuStage(state);
    const point = parsePoint(action.payload);
    if (!point) {
      return { state, events: [] };
    }
    const { x, y } = point;
    const stone = stoneOf(state, action.playerId);
    const won = makesFive(stage.board, x, y, stone);
    stage.board[y]![x] = stone;
    stage.moveCount += 1;
    stage.lastMove = { playerId: action.playerId, x, y, stone };

    const events: GameEvent[] = [
      gameEvent("gomoku.stonePlaced", "public", { playerId: action.playerId, x, y, stone }, context.now)
    ];
    const next = playerAfter(state.players, action.playerId);
    if (won) {
      stage.status = { kind: "won", winnerPlayerId: action.playerId };
      state.phase = "finished";
      events.push(gameEvent("gomoku.gameWon", "system", { winnerPlayerId: action.playerId }, context.now));
    } else if (!next || !hasLegalPlacement(stage.board, stoneOf(state, next.playerId))) {
      // Full board, or the player to move has nowhere legal to play.
      stage.status = { kind: "draw" };
      state.phase = "finished";
      events.push(gameEvent("gomoku.gameDrawn", "system", {}, context.now));
    } else {
      stage.status = { kind: "playing", playerId: next.playerId, deadline: context.now + TURN_MS };
    }
    return { state, events };
  },

  applyTimer(context: GameContext, timer: TimerIntent): ActionResult {
    const state = context.state;
    const stage = gomokuStage(state);
    // Ignore a timer left over from a turn that has already moved on.
    if (timer.id !== TURN_TIMER_ID || stage.status.kind !== "playing" || timer.runAt !== stage.status.deadline) {
      return { state, events: [] };
    }
    const skippedPlayerId = stage.status.playerId;
    const next = playerAfter(state.players, skippedPlayerId);
    stage.status = { kind: "playing", playerId: next?.playerId ?? skippedPlayerId, deadline: context.now + TURN_MS };
    return {
      state,
      events: [gameEvent("gomoku.turnSkipped", "public", { playerId: skippedPlayerId }, context.now)]
    };
  },

  getPublicView(context: GameContext): JsonObject {
    const stage = gomokuStage(context.state);
    return {
      boardSize: BOARD_SIZE,
      board: stage.board,
      moveCount: stage.moveCount,
      status: stage.status,
      // The host reads `currentPlayerId` to schedule bot turns.
      ...(stage.status.kind === "playing" ? { currentPlayerId: stage.status.playerId } : {}),
      ...(stage.lastMove ? { lastMove: stage.lastMove } : {})
    };
  },

  getPrivateView(context: GameContext, playerId: string): JsonObject {
    return context.state.playerStates[playerId] ?? {};
  },

  nextTimers(context: GameContext): TimerIntent[] {
    const { status } = gomokuStage(context.state);
    if (context.state.phase !== "active" || status.kind !== "playing" || status.deadline === null) {
      return [];
    }
    return [{ id: TURN_TIMER_ID, kind: "turn_timeout", runAt: status.deadline, payload: { playerId: status.playerId } }];
  },

  getBotDecision: gomokuDecision,

  selectBotAction(context, candidates): GameAction | null {
    const decision = gomokuDecision(context, candidates);
    if (!decision || !decision.choices.length) return null;
    if (decision.choices.length === 1) return decision.choices[0]!;
    return decision.verification!.rank([])[0] ?? null;
  }
});

export const gomokuGamePlugin = {
  gameMetadata,
  gameDefinition: gomokuDefinition
} satisfies ServerGamePlugin;

function gomokuStage(state: RoomState): GomokuStageState {
  return state.stageState as unknown as GomokuStageState;
}

function gameEvent(type: string, visibility: GameEvent["visibility"], payload: JsonObject, now: number): GameEvent {
  return { id: createGameEventId(), type, visibility, payload, createdAt: now };
}

/** Accepts only `{ x, y }` with integer board coordinates; anything else is rejected. */
function parsePoint(payload: unknown): Point | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { x, y } = payload as { x?: unknown; y?: unknown };
  if (typeof x !== "number" || typeof y !== "number" || !isOnBoard(x, y)) return null;
  return { x, y };
}

function stoneOf(state: RoomState, playerId: string): Stone {
  return state.playerStates[playerId]?.stone === "white" ? "white" : "black";
}

/** The seat that plays after `playerId`, in seat order. */
function playerAfter(players: PlayerSeat[], playerId: string): PlayerSeat | undefined {
  const index = players.findIndex((player) => player.playerId === playerId);
  return players[(index + 1) % players.length];
}

function stageForBotTurn(context: BotGameContext): GomokuStageState | null {
  const stage = gomokuStage(context.state);
  if (
    context.state.phase !== "active" ||
    stage.status.kind !== "playing" ||
    stage.status.playerId !== context.player.playerId
  ) {
    return null;
  }
  return stage;
}

function placeStone(point: Point): GameAction {
  return { type: "placeStone", payload: point };
}

function samePlacement(a: GameAction, b: GameAction): boolean {
  return a.payload.x === b.payload.x && a.payload.y === b.payload.y;
}

const searchSettings = {
  high: { depth: 4, probabilities: [1, 0, 0] },
  medium: { depth: 3, probabilities: [0.8, 0.2, 0] },
  low: { depth: 2, probabilities: [0.7, 0.25, 0.05] }
} as const;

function gomokuDecision(context: BotGameContext, offered?: readonly GameAction[]): BotDecision | null {
  const stage = stageForBotTurn(context);
  if (!stage) return null;
  const stone = stoneOf(context.state, context.player.playerId);
  const search = new GomokuSearch(stage.board);
  const patterns = gomokuTactics(stage.board, stone);
  const forced = patterns.tactics.priority === "complete five now" || patterns.tactics.priority === "block immediate five";
  const opening = !stage.board.some(row => row.some(cell => cell !== null));
  const mid = Math.floor(BOARD_SIZE / 2);
  const pool = forced ? patterns.points : opening ? [{ x: mid, y: mid }] : patterns.legal;
  const allowed = offered ? pool.filter(p => offered.some(move => samePlacement(placeStone(p), move))) : pool;
  const shortlist = forced || opening || offered ? allowed.slice() : search.candidates(stone);
  if (!forced && !offered && patterns.tactics.priority !== "positional play") {
    // Include the traditional defenses even if a stronger counterattack heads the shortlist.
    for (const p of patterns.points) {
      if (!shortlist.some(q => q.x === p.x && q.y === p.y)) shortlist.push(p);
    }
  }
  const choices = allowed.map(placeStone);
  const { depth, probabilities } = searchSettings[context.difficulty];
  return {
    instructions: "Which candidate coordinate is strongest for the side to move? Rank attacks and defenses, including counterattacks that force the opponent to reply. Five or more in a line wins. Coordinates are zero-based board[y][x].",
    state: {
      sideToMove: stone,
      opponentThrees: patterns.tactics.threats ?? [],
      opponentWinningCells: patterns.tactics.opponentWins ?? [],
      board: stage.board.map(row => row.map(cell => cell === "black" ? "B" : cell === "white" ? "W" : ".").join(""))
    },
    choices,
    verification: {
      strategy: {
        instructions: "Can the side to move safely skip a defensive move this turn and attack? Consider the opponent's strongest reply.",
        criteria: { attack: "Take the initiative with an attack now.", defend: "Answer the opponent's threat before attacking." }
      },
      rankProbabilities: probabilities,
      rank(proposals, strategy) {
        const points = shortlist.slice();
        for (const proposal of proposals) {
          const point = allowed.find(p => p.x === proposal.payload.x && p.y === proposal.payload.y);
          if (point && !points.some(p => p.x === point.x && p.y === point.y)) points.push(point);
        }
        const before = search.baseline(stone);
        const ranked = points.map(point => {
          const move = placeStone(point);
          const evaluation = search.evaluate(point, stone, depth, before);
          const suggested = proposals.findIndex(proposal => samePlacement(proposal, move));
          return {
            ...evaluation, move,
            preferred: strategy === (evaluation.attacks ? "attack" : "defend"),
            proposalRank: suggested === -1 ? proposals.length : suggested
          };
        });
        ranked.sort((a, b) => b.delta - a.delta || b.score - a.score || Number(b.preferred) - Number(a.preferred)
          || a.proposalRank - b.proposalRank);
        // Sampling a lower rank must never throw away a searched win or walk into a known loss.
        if (!ranked.length) return [];
        const best = ranked[0]!.after;
        return ranked.filter(move => best === 1 ? move.after === 1 : best === 0 || move.after > 0).map(move => move.move);
      }
    }
  };
}
