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
