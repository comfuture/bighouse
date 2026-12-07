import { cloneState, type RoomState } from "@bighouse/game-sdk/server";
import { describe, expect, it } from "vitest";
import { oneCardDefinition } from "../src/server";

function baseState(numPlayers = 2): RoomState {
  const players = Array.from({ length: numPlayers }, (_, i) => ({
    playerId: `p${i + 1}`,
    seat: i,
    connected: true,
    ready: true,
    joinedAt: 1
  }));
  return {
    room: {
      roomId: "room_unit",
      gameId: "onecard",
      mode: "default",
      minPlayers: 2,
      maxPlayers: 4,
      config: {},
      createdAt: 1
    },
    phase: "active",
    version: 2,
    players,
    stageState: {},
    playerStates: {},
    updatedAt: 1
  };
}

describe("one card bot player", () => {
  it("offers every legal suit choice, draw, and extra-turn pass using only visible cards", () => {
    const state = baseState();
    state.stageState = {
      discardPile: ["KS"], deck: ["3C"], dealtHands: { p2: ["AD"] },
      currentPlayerId: "p1", turnDirection: "clockwise", activeAttackCount: 0,
      eliminatedPlayerIds: [], hasExtraTurn: true
    };
    state.playerStates = { p1: { hand: ["7S", "6S", "9H"] }, p2: { hand: ["AD"] } };
    const context = { state, now: 1, player: state.players[0]!, difficulty: "medium" as const };
    const decision = oneCardDefinition.getBotDecision!(context)!;
    expect(decision.choices).toEqual([
      ...["S", "H", "C", "D"].map((chosenSuit) => ({ type: "playCard", payload: { card: "7S", chosenSuit } })),
      { type: "playCard", payload: { card: "6S" } },
      { type: "drawCard", payload: {} },
      { type: "pass", payload: {} }
    ]);
    for (const choice of decision.choices) {
      expect(oneCardDefinition.validateAction(context, {
        ...choice, playerId: "p1", clientActionId: "bot", expectedVersion: state.version
      })).toEqual({ ok: true });
    }
    expect(decision.state).toMatchObject({ hand: ["7S", "6S", "9H"], hands: { p2: { count: 1 } } });
    state.stageState.deck = ["JC"];
    state.stageState.dealtHands = { p2: ["5D"] };
    state.playerStates.p2 = { hand: ["5D"] };
    expect(oneCardDefinition.getBotDecision!(context)).toEqual(decision);
    expect(oneCardDefinition.getBotDecision!({ ...context, player: state.players[1]! })).toBeNull();
  });

  it("limits attack responses to defenses and the draw penalty", () => {
    const state = baseState();
    state.stageState = {
      discardPile: ["2S"], deck: ["KD"], currentPlayerId: "p1", turnDirection: "clockwise",
      activeAttackCount: 2, activeAttackCard: "2S", eliminatedPlayerIds: [], hasExtraTurn: false
    };
    state.playerStates.p1 = { hand: ["AS", "3S"] };
    const decision = oneCardDefinition.getBotDecision!({ state, now: 1, player: state.players[0]!, difficulty: "low" });
    expect(decision?.choices).toEqual([
      { type: "playCard", payload: { card: "AS" } },
      { type: "drawCard", payload: {} }
    ]);
  });

  it("selects defense cards when under attack", () => {
    const state = baseState(2);
    state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "medium" };
    state.stageState = {
      discardPile: ["5S", "2S"],
      deck: ["9D", "10C", "QH"],
      currentPlayerId: "p1",
      turnDirection: "clockwise",
      activeAttackCount: 2,
      activeAttackCard: "2S",
      eliminatedPlayerIds: [],
      hasExtraTurn: false
    };
    state.playerStates.p1 = { hand: ["AS", "5S", "9H"] };
    state.playerStates.p2 = { hand: ["3C", "4C", "6C", "8C"] };

    const action = oneCardDefinition.selectBotAction!({
      state,
      now: 1,
      player: state.players[0]!,
      difficulty: "medium"
    });

    expect(action).toEqual({ type: "playCard", payload: { card: "AS" } });
    expect(
      oneCardDefinition.validateAction(
        { state: cloneState(state), now: 1 },
        { playerId: "p1", clientActionId: "bot-defense", expectedVersion: 2, type: action!.type, payload: action!.payload }
      )
    ).toEqual({ ok: true });
  });

  it("saves attack cards when a safer card is playable", () => {
    const state = baseState(2);
    state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "medium" };
    state.stageState = {
      discardPile: ["5S"],
      deck: ["9D", "10C", "QH"],
      currentPlayerId: "p1",
      turnDirection: "clockwise",
      activeAttackCount: 0,
      eliminatedPlayerIds: [],
      hasExtraTurn: false
    };
    state.playerStates.p1 = { hand: ["AS", "5H", "9H"] };
    state.playerStates.p2 = { hand: ["3C", "4C", "6C", "8C"] };

    const action = oneCardDefinition.selectBotAction!({
      state,
      now: 1,
      player: state.players[0]!,
      difficulty: "medium"
    });

    expect(action).toEqual({ type: "playCard", payload: { card: "5H" } });
  });

  it("selects color joker defense with a chosen suit", () => {
    const state = baseState(2);
    state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "high" };
    state.stageState = {
      discardPile: ["5S", "BJ"],
      deck: ["9D", "10C", "QH"],
      currentPlayerId: "p1",
      turnDirection: "clockwise",
      activeAttackCount: 5,
      activeAttackCard: "BJ",
      eliminatedPlayerIds: [],
      hasExtraTurn: false
    };
    state.playerStates.p1 = { hand: ["CJ", "9H", "10H"] };
    state.playerStates.p2 = { hand: ["3C"] };

    const action = oneCardDefinition.selectBotAction!({
      state,
      now: 1,
      player: state.players[0]!,
      difficulty: "high"
    });

    expect(action).toEqual({ type: "playCard", payload: { card: "CJ", chosenSuit: "H" } });
  });
});
