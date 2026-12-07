import { describe, expect, it } from "vitest";
import { GomokuSearch } from "../src/bot-search";
import { emptyBoard, makesFive, otherStone, placementProblem, type Stone } from "../src/rules";

describe("Gomoku candidate verification", () => {
  it.each(["black", "white"] as const)("checks a %s counterattack against either forced block", stone => {
    const board = emptyBoard();
    const opponent = otherStone(stone);
    for (const i of [5, 6, 8]) {
      board[7]![i] = board[i]![7] = stone;
    }
    board[7]![4] = board[4]![7] = opponent;
    for (const x of [4, 5, 6]) board[10]![x] = opponent;
    const search = new GomokuSearch(board);
    const before = search.baseline(stone);
    const fork = { x: 7, y: 7 };
    const attack = search.evaluate(fork, stone, 4, before);
    const defense = search.evaluate({ x: 3, y: 10 }, stone, 4, before);
    expect(attack.delta).toBeGreaterThan(defense.delta);
    expect(attack.after).toBe(1);
    expect(search.baseline(stone)).toBe(before);
    expect(search.evaluate(fork, stone, 4, before)).toEqual(attack);
    expect(placementProblem(board, 7, 7, stone)).toBeNull();
    board[7]![7] = stone;
    const ends = [{ x: 9, y: 7 }, { x: 7, y: 9 }];
    for (const [index, block] of ends.entries()) {
      expect(placementProblem(board, block.x, block.y, opponent)).toBeNull();
      board[block.y]![block.x] = opponent;
      const finish = ends[1 - index]!;
      expect(makesFive(board, finish.x, finish.y, stone)).toBe(true);
      board[block.y]![block.x] = null;
    }
  });

  it("excludes a forbidden double three and admits a five at the same intersection", () => {
    const board = emptyBoard();
    for (const i of [6, 8]) board[7]![i] = board[i]![7] = "black";
    const intersection = { x: 7, y: 7 };
    expect(new GomokuSearch(board).candidates("black")).not.toContainEqual(intersection);
    for (const i of [5, 6, 8, 9]) board[i]![i] = "black";
    expect(new GomokuSearch(board).candidates("black")).toContainEqual(intersection);
  });

  it("scores a full-board draw as half a point", () => {
    const board = emptyBoard().map((row, y) => row.map((_, x): Stone | null => (x + 2 * y) % 4 < 2 ? "black" : "white"));
    board[0]![0] = null;
    const search = new GomokuSearch(board);
    const result = search.evaluate({ x: 0, y: 0 }, "black", 4, search.baseline("black"));
    expect(result.after).toBe(0.5);
  });
});
