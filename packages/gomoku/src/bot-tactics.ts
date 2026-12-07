import { BOARD_SIZE, DIRECTIONS, fourThreatAt, linesThrough, makesFive, otherStone, placementProblem, type Board, type Point, type Stone } from "./rules";

type ThreeThreat = {
  shape: "open three" | "broken open three";
  direction: readonly [number, number];
  ends: [Point, Point];
  gap?: Point;
};

const samePoint = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

function openThrees(board: Board, opponent: Stone): ThreeThreat[] {
  const threats: ThreeThreat[] = [];
  for (let y = 0; y < BOARD_SIZE; y++) {
    for (let x = 0; x < BOARD_SIZE; x++) {
      if (board[y]?.[x] !== opponent) continue;
      for (const direction of DIRECTIONS) {
        const [dx, dy] = direction;
        const at = (offset: number) => board[y + dy * offset]?.[x + dx * offset];
        const point = (offset: number) => ({ x: x + dx * offset, y: y + dy * offset });
        // Off-board cells are undefined, while an open end must be null.
        if (at(-1) !== null) continue;
        if (at(1) === opponent && at(2) === opponent && at(3) === null) {
          const ends: [Point, Point] = [point(-1), point(3)];
          if (ends.some(p => placementProblem(board, p.x, p.y, opponent) === null)) {
            threats.push({ shape: "open three", direction, ends });
          }
        } else if (at(3) === opponent && at(4) === null) {
          const gapOffset = at(1) === null && at(2) === opponent ? 1 : at(2) === null && at(1) === opponent ? 2 : 0;
          if (!gapOffset) continue;
          const gap = point(gapOffset);
          if (placementProblem(board, gap.x, gap.y, opponent) === null) {
            threats.push({ shape: "broken open three", direction, ends: [point(-1), point(4)], gap });
          }
        }
      }
    }
  }
  return threats;
}

// Defend straight open threes first, then cover intersecting threats. Prefer
// occupying its gap, which also prevents the opponent from making a closed four.
function threeDefenses(candidates: Point[], threats: ThreeThreat[]): Point[] {
  let mostStraight = 0;
  let highestCoverage = 0;
  let mostGaps = 0;
  const defenses: Point[] = [];
  for (const point of candidates) {
    let straight = 0;
    let covered = 0;
    let gaps = 0;
    for (const threat of threats) {
      if (threat.gap && samePoint(threat.gap, point)) {
        covered++;
        gaps++;
      } else if (threat.ends.some(end => samePoint(end, point))) {
        covered++;
        if (threat.shape === "open three") straight++;
      }
    }
    if (!covered) continue;
    const comparison = straight - mostStraight || covered - highestCoverage || gaps - mostGaps;
    if (comparison < 0) continue;
    if (comparison > 0) defenses.length = 0;
    mostStraight = straight;
    highestCoverage = covered;
    mostGaps = gaps;
    defenses.push(point);
  }
  return defenses;
}

export function gomokuTactics(board: Board, stone: Stone) {
  const legal: Point[] = [];
  const wins: Point[] = [];
  const opponentWins: Array<Point & { shape: string }> = [];
  const blocks: Point[] = [];
  const opponent = otherStone(stone);
  for (let y = 0; y < BOARD_SIZE; y++) {
    for (let x = 0; x < BOARD_SIZE; x++) {
      if (board[y]?.[x] !== null) continue;
      const point = { x, y };
      // A five is always legal for its maker, even at a double-three intersection.
      const threat = fourThreatAt(board, x, y, opponent);
      if (threat) opponentWins.push({ ...point, shape: threat });
      if (placementProblem(board, x, y, stone) !== null) continue;
      legal.push(point);
      if (makesFive(board, x, y, stone)) wins.push(point);
      if (threat) blocks.push(point);
    }
  }
  if (wins.length) return { legal, points: wins, tactics: { priority: "complete five now" } };
  // Covers both ends of an open four, the sole end of a half-open four,
  // and interior holes that complete five. An open four may already be lost.
  if (blocks.length) return { legal, points: blocks, tactics: { priority: "block immediate five", opponentWins } };

  const threats = openThrees(board, opponent);
  if (threats.length) {
    const defenses = threeDefenses(legal, threats);
    if (defenses.length) return { legal, points: defenses, tactics: { priority: "defend open threes", threats } };
  }
  const openFours = legal.filter(({ x, y }) =>
    linesThrough(board, x, y, stone).some(line => line.length === 4 && line.openEnds === 2));
  if (openFours.length) return { legal, points: openFours, tactics: { priority: "create an open four" } };
  return { legal, points: legal, tactics: { priority: "positional play", threats, opponentWins } };
}
