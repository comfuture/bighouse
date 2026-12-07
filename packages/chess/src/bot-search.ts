import type { Chess, Color, Move, PieceSymbol, Square } from "chess.js";

export const pieceValues: Record<PieceSymbol, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
export const mateScore = 100_000;

export function positionScore(chess: Chess, side: Color): number {
  let score = 0;
  const exposed = { w: 0, b: 0 };
  for (const row of chess.board()) {
    for (const piece of row) {
      if (!piece) continue;
      const { type, color, square } = piece;
      const enemy = color === "w" ? "b" : "w";
      const file = square.charCodeAt(0) - 97;
      const rank = Number(square[1]) - 1;
      const advance = color === "w" ? rank : 7 - rank;
      const centrality = 7 - Math.abs(3.5 - file) - Math.abs(3.5 - rank);
      let value = pieceValues[type];
      if (type === "n" || type === "b") value += 5 * centrality;
      if (type === "p") value += 3 * advance + centrality;
      if (type === "k" && advance === 0 && (file === 6 || file === 2)) value += 18;
      if (type !== "k" && chess.isAttacked(square, enemy)) {
        let risk = pieceValues[type];
        if (chess.isAttacked(square, color)) {
          const attackers = chess.attackers(square, enemy);
          const cheapest = Math.min(...attackers.map(from => {
            const attacker = chess.get(from)!.type;
            return attacker === "k" ? mateScore : pieceValues[attacker];
          }));
          risk -= cheapest;
        }
        exposed[color] = Math.max(exposed[color], risk);
      }
      score += color === "w" ? value : -value;
    }
  }
  // Discount a loose piece more when its opponent has the move. Pins and legal
  // recaptures are checked by the search rather than inferred from this estimate.
  score += Math.round(exposed.b * (chess.turn() === "w" ? 0.7 : 0.15))
    - Math.round(exposed.w * (chess.turn() === "b" ? 0.7 : 0.15));
  return side === "w" ? score : -score;
}

export function checkResponse(move: Move, checkers: readonly Square[]): string | undefined {
  if (!checkers.length) return undefined;
  if (move.piece === "k") return checkers.length > 1 ? "king escape from double check" : "king escape";
  const capturedSquare = move.isEnPassant() ? move.to[0] + move.from[1]! : move.to;
  return checkers.some(square => square === capturedSquare) ? "capture the checker" : "interpose";
}

export function checkingPieces(chess: Chess): Square[] {
  if (!chess.isCheck()) return [];
  const side = chess.turn();
  return chess.attackers(chess.findPiece({ type: "k", color: side })[0]!, side === "w" ? "b" : "w");
}

function priority(chess: Chess, san: string): number {
  if (san.endsWith("#")) return mateScore;
  const target = san.match(/([a-h][1-8])(?:=[QRBN])?[+#]?$/)?.[1] as Square | undefined;
  let score = 0;
  if (target && san.includes("x")) score += pieceValues[chess.get(target)?.type ?? "p"];
  if (san.includes("=Q")) score += pieceValues.q - pieceValues.p;
  if (san.endsWith("+")) score += 80;
  if (target) score += 7 - Math.abs("a".charCodeAt(0) + 3.5 - target.charCodeAt(0)) - Math.abs(4.5 - Number(target[1]));
  return score;
}

type Line = { score: number; moves: string[]; responses: string[] };

// Choose the worst legal reply for the bot and its best searched answer.
export function continuation(chess: Chess, side: Color, remaining: number, ceiling = Infinity): Line {
  const ply = 3 - remaining;
  if (chess.isCheckmate()) return { score: (chess.turn() === side ? -1 : 1) * (mateScore - ply), moves: [], responses: [] };
  if (chess.isDraw()) return { score: 0, moves: [], responses: [] };
  if (remaining === 0) return { score: positionScore(chess, side), moves: [], responses: [] };

  const ranked = chess.moves().map(san => ({ san, priority: priority(chess, san) })).sort((a, b) => b.priority - a.priority);
  const maximize = chess.turn() === side;
  // Every opponent response must be covered before calling a move mate in two.
  // For our follow-up, examine the best forcing moves; always include a quiet
  // continuation and examine every legal escape from check.
  const replies = !maximize || chess.isCheck() ? ranked : ranked.slice(0, 4);
  const quiet = ranked.find(({ san }) => !/[x+#=]/u.test(san));
  if (quiet && !replies.includes(quiet)) replies.push(quiet);
  const checkers = checkingPieces(chess);
  let best: Line | undefined;
  for (const { san } of replies) {
    const move = chess.move(san, { strict: true });
    try {
      const line = continuation(chess, side, remaining - 1, maximize ? Infinity : best?.score);
      if (!best || (maximize ? line.score > best.score : line.score < best.score)) {
        const response = checkResponse(move, checkers);
        best = { score: line.score, moves: [san, ...line.moves], responses: response ? [san + " (" + response + ")", ...line.responses] : line.responses };
      }
    } finally {
      chess.undo();
    }
    if (maximize && best && (best.score >= ceiling || best.score >= mateScore - 3)) break;
    if (!maximize && best && best.score <= -mateScore + 2) break;
  }
  return best!;
}
