import { BOARD_SIZE, DIRECTIONS, isOnBoard, otherStone, placementProblem, type Board, type Point, type Stone } from "./rules";

const cells = BOARD_SIZE * BOARD_SIZE;
const points = Array.from({ length: cells }, (_, id) => ({ x: id % BOARD_SIZE, y: Math.floor(id / BOARD_SIZE) }));
const center = Math.floor(BOARD_SIZE / 2);
const centerBias = points.map(({ x, y }) => -Math.abs(x - center) - Math.abs(y - center));

// Every possible five, including ones with internal gaps. Overlapping windows
// reward an open end or an intersection without treating a wall as open.
const windows: number[][] = [];
const through = points.map((): number[] => []);
for (const { x, y } of points) {
  for (const [dx, dy] of DIRECTIONS) {
    if (!isOnBoard(x + 4 * dx, y + 4 * dy)) continue;
    const line = Array.from({ length: 5 }, (_, i) => (y + i * dy) * BOARD_SIZE + x + i * dx);
    for (const id of line) through[id]!.push(windows.length);
    windows.push(line);
  }
}

const WIN = 1_000_000;
// The final ordering weight exceeds all contributions from non-winning windows on one square.
const orderWeight = [0, 1, 14, 300, 100_000, 0];
const positionWeight = [0, 1, 12, 160, 2_500, 0];
const winThreat = orderWeight[4]!;
const trials = 8;
const searchWeight = 16;

function estimate(score: number): number {
  if (Math.abs(score) >= WIN - 32) return score > 0 ? 1 : 0;
  // A monotone, uncalibrated estimate from the side-to-move's perspective.
  return 0.5 + 0.49 * score / (500 + Math.abs(score));
}

export class GomokuSearch {
  private readonly board: Board;
  private readonly counts = { black: new Uint8Array(windows.length), white: new Uint8Array(windows.length) };
  private readonly priority = { black: new Int32Array(cells), white: new Int32Array(cells) };
  private readonly ordering = new Int32Array(cells);
  private balance = 0; // Positive favors black.

  constructor(board: Board) {
    this.board = board.map(row => row.slice());
    for (const [id, { x, y }] of points.entries()) {
      const stone = board[y]![x];
      if (stone) this.update(id, stone, 1);
    }
  }

  private update(id: number, stone: Stone, delta: 1 | -1) {
    const { x, y } = points[id]!;
    this.board[y]![x] = delta === 1 ? stone : null;
    for (const w of through[id]!) {
      const black = this.counts.black[w]!;
      const white = this.counts.white[w]!;
      this.counts[stone][w] = this.counts[stone][w]! + delta;
      const nextBlack = this.counts.black[w]!;
      const nextWhite = this.counts.white[w]!;
      const blackChange = (nextWhite ? 0 : orderWeight[nextBlack]!) - (white ? 0 : orderWeight[black]!);
      const whiteChange = (nextBlack ? 0 : orderWeight[nextWhite]!) - (black ? 0 : orderWeight[white]!);
      this.balance += (nextWhite ? 0 : positionWeight[nextBlack]!) - (nextBlack ? 0 : positionWeight[nextWhite]!)
        - (white ? 0 : positionWeight[black]!) + (black ? 0 : positionWeight[white]!);
      for (const cell of windows[w]!) {
        this.priority.black[cell] = this.priority.black[cell]! + blackChange;
        this.priority.white[cell] = this.priority.white[cell]! + whiteChange;
      }
    }
  }

  private ordered(stone: Stone, width: number, leaf = false) {
    const own = this.priority[stone];
    const enemy = this.priority[otherStone(stone)];
    const wins: number[] = [];
    const blocks: number[] = [];
    const empty: number[] = [];
    for (let id = 0; id < cells; id++) {
      const { x, y } = points[id]!;
      if (this.board[y]![x] !== null) continue;
      empty.push(id);
      if (own[id]! >= winThreat) wins.push(id);
      if (enemy[id]! >= winThreat) blocks.push(id);
    }
    if (wins.length) return { moves: wins, wins: true, threats: blocks.length };
    const legal = (id: number) => {
      const { x, y } = points[id]!;
      return placementProblem(this.board, x, y, stone) === null;
    };
    const defenses = blocks.filter(legal);
    if (defenses.length) return { moves: defenses, wins: false, threats: blocks.length };
    if (leaf && !blocks.length) {
      const anyLegal = empty.find(legal);
      return { moves: anyLegal === undefined ? [] : [anyLegal], wins: false, threats: 0 };
    }
    for (const id of empty) {
      const attack = own[id]!;
      const defend = enemy[id]!;
      this.ordering[id] = (2 * Math.max(attack, defend) + attack + defend) * BOARD_SIZE + centerBias[id]!;
    }
    empty.sort((a, b) => this.ordering[b]! - this.ordering[a]!);
    const moves: number[] = [];
    for (const id of empty) {
      if (legal(id)) moves.push(id);
      if (moves.length === width) break;
    }
    return { moves, wins: false, threats: blocks.length };
  }

  candidates(stone: Stone) {
    return this.ordered(stone, 18).moves.map(id => points[id]!);
  }

  private search(stone: Stone, depth: number, ply: number, alpha: number, beta: number): number {
    const { moves, wins, threats } = this.ordered(stone, 6, depth <= 0);
    if (!moves.length) return 0;
    if (wins) return WIN - ply;
    if (threats > 1 || (threats && this.priority[otherStone(stone)][moves[0]!]! < winThreat)) return -WIN + ply + 1;
    // Extend a compulsory block up to four extra plies, so a four-three or a
    // sequence of closed fours is not valued just before the forced reply.
    if (depth <= 0 && (!threats || depth <= -4)) return stone === "black" ? this.balance : -this.balance;
    let best = -Infinity;
    for (const id of moves) {
      this.update(id, stone, 1);
      const value = -this.search(otherStone(stone), depth - 1, ply + 1, -beta, -alpha);
      this.update(id, stone, -1);
      best = Math.max(best, value);
      alpha = Math.max(alpha, value);
      if (alpha >= beta) break;
    }
    return best;
  }

  // Replay paired continuations to completion with the same seeds on every candidate.
  // Each side takes wins/forced blocks first and otherwise varies among its top three.
  private playout(stone: Stone, seed: number): number {
    const history: number[] = [];
    const start = stone;
    let result = 0.5;
    while (true) {
      const { moves, wins } = this.ordered(stone, 3);
      if (!moves.length) break;
      if (wins) {
        result = stone === start ? 1 : 0;
        break;
      }
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const roll = seed / 0x100000000;
      const rank = roll < 0.7 ? 0 : roll < 0.9 ? 1 : 2;
      const id = moves[Math.min(rank, moves.length - 1)]!;
      this.update(id, stone, 1);
      history.push(id);
      stone = otherStone(stone);
    }
    for (const id of history.reverse()) {
      stone = otherStone(stone);
      this.update(id, stone, -1);
    }
    return result;
  }

  private estimatePosition(stone: Stone, searchScore: number) {
    const forecast = estimate(searchScore);
    if (forecast === 0 || forecast === 1) return forecast;
    let earned = 0;
    for (let i = 0; i < trials; i++) earned += this.playout(stone, Math.imul(i + 1, 2654435761));
    return (earned + searchWeight * forecast) / (trials + searchWeight);
  }

  baseline(stone: Stone) {
    return this.estimatePosition(stone, stone === "black" ? this.balance : -this.balance);
  }

  evaluate(point: Point, stone: Stone, depth: number, before: number) {
    const id = point.y * BOARD_SIZE + point.x;
    const opponent = otherStone(stone);
    const attacks = this.priority[stone][id]! >= this.priority[opponent][id]!;
    const wins = this.priority[stone][id]! >= winThreat;
    this.update(id, stone, 1);
    const replyScore = wins ? -WIN : this.search(opponent, depth - 1, 1, -Infinity, Infinity);
    const after = 1 - this.estimatePosition(opponent, replyScore);
    this.update(id, stone, -1);
    return { score: -replyScore, before, after, delta: after - before, attacks };
  }
}
