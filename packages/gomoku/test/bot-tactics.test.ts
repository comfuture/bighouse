import { describe, expect, it } from "vitest";
import { gomokuTactics } from "../src/bot-tactics";
import { DIRECTIONS, emptyBoard, placementProblem, type Board, type Stone } from "../src/rules";

function line(board: Board, stone: Stone | null, xs: number[], y = 7) {
  for (const x of xs) board[y]![x] = stone;
}

describe("Gomoku tactical candidates", () => {
  for (const [dx, dy] of DIRECTIONS) {
    it(`blocks both ends of a straight three along (${dx},${dy})`, () => {
      const board = emptyBoard();
      for (const i of [-1, 0, 1]) board[7 + i * dy]![7 + i * dx] = "black";
      const { points } = gomokuTactics(board, "white");
      expect(points).toHaveLength(2);
      for (const i of [-2, 2]) expect(points).toContainEqual({ x: 7 + i * dx, y: 7 + i * dy });
    });
  }

  it.each([[5, 6, 8], [5, 7, 8]])("plugs the gap in a broken open three (%i ...)", (...xs) => {
    const board = emptyBoard();
    line(board, "white", xs);
    const gap = xs.includes(6) ? 7 : 6;
    expect(gomokuTactics(board, "black").points).toEqual([{ x: gap, y: 7 }]);
  });

  it("recognizes open, one-ended, edge and split fours before a straight three", () => {
    const board = emptyBoard();
    line(board, "white", [4, 5, 6], 2);
    line(board, "white", [4, 5, 6, 7]);
    expect(gomokuTactics(board, "black")).toMatchObject({
      points: [{ x: 3, y: 7 }, { x: 8, y: 7 }], tactics: { opponentWins: [{ shape: "open four" }, { shape: "open four" }] }
    });
    board[7]![3] = "black";
    expect(gomokuTactics(board, "black")).toMatchObject({ points: [{ x: 8, y: 7 }], tactics: { opponentWins: [{ shape: "one-ended four" }] } });
    line(board, null, [3, 4, 5, 6, 7]);
    line(board, "white", [0, 1, 2, 3]);
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 4, y: 7 }]);
    board[7]![2] = null;
    board[7]![4] = "white";
    expect(gomokuTactics(board, "black")).toMatchObject({ points: [{ x: 2, y: 7 }], tactics: { opponentWins: [{ shape: "broken four" }] } });
  });

  it("takes its own win first and otherwise defends an open three before attacking or blocking a broken three", () => {
    const board = emptyBoard();
    line(board, "black", [4, 5, 6, 7], 1);
    line(board, "white", [5, 6, 7]);
    line(board, "white", [4, 6, 7], 11);
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 3, y: 1 }, { x: 8, y: 1 }]);
    board[1]![7] = null;
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 4, y: 7 }, { x: 8, y: 7 }]);
  });

  it("chooses the shared defense for two straight threes", () => {
    const board = emptyBoard();
    line(board, "white", [4, 5, 6]);
    for (const y of [4, 5, 6]) board[y]![7] = "white";
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 7, y: 7 }]);
  });

  it("uses legal end blocks when a broken three's gap is forbidden", () => {
    const board = emptyBoard();
    line(board, "white", [5, 6, 8]);
    for (const [x, y] of [[7, 6], [7, 8], [6, 6], [8, 8]] as const) board[y]![x] = "black";
    expect(placementProblem(board, 7, 7, "black")).toBe("double-three");
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 4, y: 7 }, { x: 9, y: 7 }]);
  });

  it("distinguishes the board edge from an open end", () => {
    const board = emptyBoard();
    line(board, "white", [0, 1, 2]);
    expect(gomokuTactics(board, "black").tactics.priority).toBe("positional play");
    line(board, "black", [5, 6, 7], 2);
    expect(gomokuTactics(board, "black").points).toEqual([{ x: 4, y: 2 }, { x: 8, y: 2 }]);
  });
});
