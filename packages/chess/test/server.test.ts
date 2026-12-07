import { cloneState, type RoomState } from "@bighouse/game-sdk/server";
import { describe, expect, it } from "vitest";
import { chessDefinition } from "../src/server";

function baseState(): RoomState {
  return {
    room: {
      roomId: "room_unit",
      gameId: "chess",
      mode: "default",
      minPlayers: 2,
      maxPlayers: 2,
      config: {},
      createdAt: 1
    },
    phase: "active",
    version: 2,
    players: [
      { playerId: "p1", seat: 0, connected: true, ready: true, joinedAt: 1 },
      { playerId: "p2", seat: 1, connected: true, ready: true, joinedAt: 1 }
    ],
    stageState: {},
    playerStates: {},
    updatedAt: 1
  };
}

describe("chess bot player", () => {
  it("offers every legal promotion to Clef at every difficulty", () => {
    const state = baseState();
    const fen = "4k3/P7/8/8/8/8/8/4K3 w - - 0 1";
    state.stageState = {
      ...chessDefinition.initialStageState({ room: state.room, players: state.players, now: 1 }),
      fen
    };
    state.playerStates.p1 = { color: "white" };
    const context = { state, now: 10, player: state.players[0]!, difficulty: "high" as const };
    const decision = chessDefinition.getBotDecision!(context)!;
    expect(decision.state.fen).toBe(fen);
    expect(decision.choices).toHaveLength(9);
    expect(decision.choices.filter(move => move.payload.from === "a7").map(move => move.payload.promotion).sort())
      .toEqual(["b", "n", "q", "r"]);
    for (const choice of decision.choices) {
      expect(chessDefinition.validateAction(context, {
        ...choice, playerId: "p1", clientActionId: "candidate", expectedVersion: state.version
      })).toEqual({ ok: true });
    }
    const low = chessDefinition.getBotDecision!({ ...context, difficulty: "low" })!;
    expect(low.choices.map(choice => choice.payload)).toEqual(decision.choices.map(choice => choice.payload));
    expect(chessDefinition.getBotDecision!({ ...context, player: state.players[1]! })).toBeNull();
    expect(chessDefinition.getBotDecision!({ ...context, now: 900_001 })).toBeNull();
  });

  it("selects legal promotions with a promotion payload", () => {
    const state = baseState();
    state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "high" };
    state.stageState = {
      fen: "4k3/P7/8/8/8/8/8/4K3 w - - 0 1",
      moveHistory: [],
      history: [],
      clocks: { white: 900_000, black: 900_000 },
      clockStartedAt: null,
      outcome: null
    };
    state.playerStates.p1 = { color: "white" };
    state.playerStates.p2 = { color: "black" };

    const action = chessDefinition.selectBotAction!({
      state,
      now: 10,
      player: state.players[0]!,
      difficulty: "high"
    });

    expect(action).toEqual({
      type: "move",
      payload: { from: "a7", to: "a8", promotion: "q" }
    });
    expect(
      chessDefinition.validateAction(
        { state: cloneState(state), now: 10 },
        { playerId: "p1", clientActionId: "bot-promotion", expectedVersion: 2, type: action!.type, payload: action!.payload }
      )
    ).toEqual({ ok: true });
  });

  it("does not let immediate capture bonuses override material evaluation", () => {
    const state = baseState();
    state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "high" };
    state.stageState = {
      fen: "4k3/8/8/1r6/Q7/8/4b3/6K1 w - - 0 1",
      moveHistory: [],
      history: [],
      clocks: { white: 900_000, black: 900_000 },
      clockStartedAt: null,
      outcome: null
    };
    state.playerStates.p1 = { color: "white" };
    state.playerStates.p2 = { color: "black" };

    const action = chessDefinition.selectBotAction!({
      state,
      now: 10,
      player: state.players[0]!,
      difficulty: "high"
    });

    expect(action).not.toEqual({
      type: "move",
      payload: { from: "a4", to: "b5" }
    });
    expect(action).toBeTruthy();
    expect(
      chessDefinition.validateAction(
        { state: cloneState(state), now: 10 },
        { playerId: "p1", clientActionId: "bot-material", expectedVersion: 2, type: action!.type, payload: action!.payload }
      )
    ).toEqual({ ok: true });
  });
});
