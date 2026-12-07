import { afterEach, describe, expect, it, vi } from "vitest";
import { selectBotMove } from "../src/core/bot-decision";
import type { BotDifficulty, BotGameContext, GameAction } from "../src/core/game";
import { getGameDefinition } from "../src/games/registry";

const player = { playerId: "bot", connected: true, ready: true, seat: 0, joinedAt: 1 };
const context: BotGameContext = {
  player, difficulty: "high", now: 2,
  state: {
    phase: "active", version: 1, updatedAt: 1, players: [player], stageState: {}, playerStates: {},
    room: { roomId: "test", gameId: "gomoku", mode: "default", minPlayers: 2, maxPlayers: 2, config: {}, createdAt: 1 }
  }
};
const moves = [0, 1, 2, 3].map(x => ({ type: "placeStone", payload: { x, y: 0 } }));
const probabilities = { move_0: 0.05, move_1: 0.15, move_2: 0.5, move_3: 0.3 };

function fixture(choices: GameAction[] = moves) {
  const run = vi.fn().mockResolvedValue({ answers: { move: { type: "choice", choice: "move_2", probabilities } } });
  const fallback = vi.fn(() => moves[0]!);
  const definition = {
    ...getGameDefinition("gomoku"),
    getBotDecision: () => ({ instructions: "Choose a move", state: { side: "black" }, choices }),
    selectBotAction: fallback
  };
  const select = (difficulty: BotDifficulty) => selectBotMove({ run }, definition, { ...context, difficulty });
  return { select, run, fallback };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Clef bot decisions", () => {
  it.each([
    ["high", 0.9999, 2],
    ["medium", 0, 2], ["medium", 0.7999, 2], ["medium", 0.8, 3], ["medium", 0.9999, 3],
    ["low", 0, 2], ["low", 0.3999, 2], ["low", 0.4, 3],
    ["low", 0.7999, 3], ["low", 0.8, 1], ["low", 0.9999, 1]
  ] as const)("samples %s at %f from the model ranking", async (difficulty, roll, index) => {
    vi.spyOn(Math, "random").mockReturnValue(roll);
    const { select, fallback } = fixture();
    expect(await select(difficulty)).toEqual(moves[index]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("can choose the runner-up on consecutive medium turns", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.85).mockReturnValueOnce(0.91).mockReturnValueOnce(0.1);
    const { select } = fixture();
    expect(await select("medium")).toEqual(moves[3]);
    expect(await select("medium")).toEqual(moves[3]);
    expect(await select("medium")).toEqual(moves[2]);
  });

  it("keeps Clef's selected move first when two probabilities tie", async () => {
    const { run, select } = fixture(moves.slice(0, 2));
    run.mockResolvedValue({ answers: { move: { choice: "move_1", probabilities: { move_0: 0.5, move_1: 0.5 } } } });
    expect(await select("high")).toEqual(moves[1]);
  });

  it("sends per-move facts to Clef and returns a plain action for ranked and forced moves", async () => {
    const choices = moves.slice(0, 2).map(move => ({ ...move, facts: { materialGain: 100 } }));
    const { run, select } = fixture(choices);
    run.mockResolvedValue({ answers: { move: { probabilities: { move_0: 0.2, move_1: 0.8 } } } });
    expect(await select("high")).toEqual(moves[1]);
    expect(JSON.parse(run.mock.calls[0]![1].questions.move.criteria.move_1).facts).toEqual({ materialGain: 100 });
    expect(await fixture(choices.slice(0, 1)).select("high")).toEqual(moves[0]);
  });

  it("uses a permitted Gomoku defense even when inference fails on low difficulty", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const game = getGameDefinition("gomoku");
    const stageState = game.initialStageState({ room: context.state.room, players: [player], now: 1 });
    const board = stageState.board as Array<Array<string | null>>;
    for (const x of [6, 7, 8]) board[7]![x] = "white";
    const state = { ...context.state, stageState, playerStates: { bot: { stone: "black" } } };
    const run = vi.fn().mockRejectedValue(new Error("offline"));
    const action = await selectBotMove({ run }, game, { ...context, state, difficulty: "low" });
    expect(run).toHaveBeenCalledOnce();
    expect([{ x: 5, y: 7 }, { x: 9, y: 7 }]).toContainEqual(action?.payload);
  });

  it("uses the last available rank with two legal moves", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const { select, run } = fixture(moves.slice(0, 2));
    run.mockResolvedValue({ answers: { move: { probabilities: { move_0: 0.2, move_1: 0.8 } } } });
    expect(await select("low")).toEqual(moves[0]);
  });

  it("skips inference for forced moves and empty candidate lists", async () => {
    for (const choices of [[], moves.slice(0, 1)]) {
      const { select, run, fallback } = fixture(choices);
      expect(await select("low")).toEqual(choices[0] ?? null);
      expect(run).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    }
  });

  it("uses the local strategy if Clef fails or sends an incomplete ranking", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { select, run, fallback } = fixture();
    run.mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ answers: { move: { probabilities: { move_0: 1 } } } })
      .mockResolvedValueOnce({ answers: { move: { probabilities: { ...probabilities, move_1: NaN } } } });
    for (let i = 0; i < 3; i++) expect(await select("high")).toEqual(moves[0]);
    expect(fallback).toHaveBeenCalledTimes(3);
  });
});

describe("verified Gomoku decisions", () => {
  it.each(["fork", "defend", "offline"] as const)("checks the %s line even when Clef recommends the wrong strategy and cell", async scenario => {
    const game = getGameDefinition("gomoku");
    const stageState = game.initialStageState({ room: context.state.room, players: [player], now: 1 });
    const board = stageState.board as Array<Array<string | null>>;
    const fork = scenario !== "defend";
    if (fork) {
      for (const i of [5, 6, 8]) {
        board[7]![i] = "black";
        board[i]![7] = "black";
      }
      board[7]![4] = board[4]![7] = "white";
    } else {
      board[4]![6] = board[4]![7] = "black";
    }
    for (const x of [4, 5, 6]) board[10]![x] = "white";
    const snapshot = JSON.stringify(board);
    const state = { ...context.state, stageState, playerStates: { bot: { stone: "black" } } };
    const run = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      const { strategy, move } = input.questions as { strategy: { criteria: Record<string, string> }; move: { criteria: Record<string, string> } };
      expect(Object.keys(strategy.criteria)).toEqual(["attack", "defend"]);
      if (scenario === "offline") throw new Error("offline");
      const probabilities = Object.fromEntries(Object.entries(move.criteria).map(([id, value]) => {
        const { payload } = JSON.parse(value);
        return [id, payload.x === 3 && payload.y === (fork ? 10 : 4) ? 1 : 0];
      }));
      return { answers: { strategy: { choice: fork ? "defend" : "attack" }, move: { probabilities } } };
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const selected = await selectBotMove({ run }, game, { ...context, state });
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.stringify(board)).toBe(snapshot);
    if (fork) expect(selected?.payload).toEqual({ x: 7, y: 7 });
    else expect([{ x: 3, y: 10 }, { x: 7, y: 10 }]).toContainEqual(selected?.payload);
  });

  it.each([
    ["high", 0.999, 0],
    ["medium", 0.799, 0], ["medium", 0.8, 1],
    ["low", 0.699, 0], ["low", 0.7, 1], ["low", 0.949, 1], ["low", 0.95, 2]
  ] as const)("samples %s at %f from the verified ranking", async (difficulty, roll, rank) => {
    const game = getGameDefinition("gomoku");
    const stageState = game.initialStageState({ room: context.state.room, players: [player], now: 1 });
    (stageState.board as Array<Array<string | null>>)[7]![7] = "white";
    const state = { ...context.state, stageState };
    const decision = game.getBotDecision!({ ...context, state, difficulty })!;
    const ranking = [moves[3]!, moves[0]!, moves[1]!];
    const checked = vi.spyOn(decision.verification!, "rank").mockReturnValue(ranking);
    vi.spyOn(Math, "random").mockReturnValue(roll);
    const run = vi.fn().mockResolvedValue({ answers: { strategy: { choice: "defend" }, move: { probabilities } } });
    const selected = await selectBotMove({ run }, { ...game, getBotDecision: () => ({ ...decision, choices: moves }) }, { ...context, state, difficulty });
    expect(checked).toHaveBeenCalledWith([moves[2], moves[3], moves[1]], "defend");
    expect(selected).toEqual(ranking[rank]);
  });
});

describe("verified chess move selection", () => {
  it.each([true, false])("verifies the fork through the room selector with model available=%s", async available => {
    const game = getGameDefinition("chess");
    const room = { ...context.state.room, gameId: "chess" };
    const stageState = game.initialStageState({ room, players: [player], now: 1 });
    stageState.fen = "r3k3/8/8/1N6/8/8/4K3/8 w - - 0 1";
    const state = { ...context.state, room, stageState, playerStates: { bot: { color: "white" } } };
    const run = vi.fn(async (_model: string, input: Record<string, unknown>) => {
      if (!available) throw new Error("offline");
      const { strategy, move } = input.questions as { strategy: { criteria: object }; move: { criteria: Record<string, string> } };
      expect(strategy.criteria).toHaveProperty("defend");
      const choices = Object.entries(move.criteria).map(([id, json]) => ({ id, ...JSON.parse(json) }));
      expect(choices.find(c => c.facts.san === "Nc7+").facts.variation).toHaveLength(3);
      return { answers: { strategy: { choice: "defend" }, move: { probabilities:
        Object.fromEntries(choices.map(c => [c.id, c.facts.san === "Nc7+" ? 0 : 0.1])) } } };
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await selectBotMove({ run }, game, { ...context, state })).toEqual({ type: "move", payload: { from: "b5", to: "c7" } });
    expect(run).toHaveBeenCalledOnce();
    if (available) await expect(run.mock.results[0]!.value).resolves.toMatchObject({ answers: { strategy: { choice: "defend" } } });
  });
});
