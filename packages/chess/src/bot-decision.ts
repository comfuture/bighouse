import type { BotDecision, BotDifficulty, JsonObject } from "@bighouse/game-sdk/server";
import type { Chess, Color, Move, PieceSymbol, Square } from "chess.js";

export const pieceValues: Record<PieceSymbol, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

type TacticalFacts = JsonObject & {
  outcome?: string;
  allowsMateInOne?: string;
  immediateMaterialBalance?: number;
};

const sideName = (side: Color) => side === "w" ? "White" : "Black";

function positionPattern(chess: Chess): string | undefined {
  const side = chess.turn();
  const kings = {
    w: chess.findPiece({ type: "k", color: "w" })[0]!,
    b: chess.findPiece({ type: "k", color: "b" })[0]!
  };
  if (chess.isCheck()) {
    const checkers = chess.attackers(kings[side], side === "w" ? "b" : "w");
    if (checkers.length >= 2) {
      return `Double check on ${sideName(side)} from ${checkers.join(" and ")}. The king must move to safety.`;
    }
    return undefined;
  }
  const pieces = chess.board().flat().filter(piece => piece !== null);
  if (pieces.length < 3 || pieces.some(piece => piece.type !== "p" && piece.type !== "k")) return undefined;
  const whitePawn = pieces.find(piece => piece.type === "p" && piece.color === "w");
  const blackPawn = pieces.find(piece => piece.type === "p" && piece.color === "b");
  if (pieces.length === 4 && whitePawn && blackPawn) {
    // Trébuchet: pawns locked head-on, each king beside the enemy pawn, on opposite flanks.
    const whiteSquare = whitePawn.square;
    const blackSquare = blackPawn.square;
    const whiteFlank = kings.w.charCodeAt(0) - whiteSquare.charCodeAt(0);
    const blackFlank = kings.b.charCodeAt(0) - blackSquare.charCodeAt(0);
    if (whiteSquare[0] === blackSquare[0] && Number(whiteSquare[1]) + 1 === Number(blackSquare[1]) &&
        kings.w[1] === blackSquare[1] && kings.b[1] === whiteSquare[1] && Math.abs(whiteFlank) === 1 && whiteFlank === -blackFlank) {
      return `Trébuchet (mutual zugzwang): ${sideName(side)} must give up the defense of its pawn. Aim to leave the opponent to move in this pattern.`;
    }
  }
  const fileDistance = Math.abs(kings.w.charCodeAt(0) - kings.b.charCodeAt(0));
  const rankDistance = Math.abs(Number(kings.w[1]) - Number(kings.b[1]));
  if ((fileDistance === 0 && rankDistance === 2) || (fileDistance === 2 && rankDistance === 0)) {
    const middleFile = String.fromCharCode((kings.w.charCodeAt(0) + kings.b.charCodeAt(0)) / 2);
    const middleRank = (Number(kings.w[1]) + Number(kings.b[1])) / 2;
    if (chess.get(`${middleFile}${middleRank}` as Square)) return undefined;
    return `Direct opposition in a pawn ending: ${sideName(side)} to move. Consider a spare pawn tempo before yielding ground with the king.`;
  }
  return undefined;
}

function materialGain(move: Move): number {
  return (move.captured ? pieceValues[move.captured] : 0) + (move.promotion ? pieceValues[move.promotion] - pieceValues.p : 0);
}

// Report forcing replies as evidence for Clef. A legal recapture on the same
// square illustrates the exchange; it does not prove a longer sequence safe.
function opponentTactics(chess: Chess, gained: number): TacticalFacts {
  const replies = chess.moves();
  const mate = replies.find(san => san.endsWith("#"));
  if (mate) return { allowsMateInOne: mate };
  const checks = replies.filter(san => san.endsWith("+"));
  let biggestLoss = 0;
  let exchange: JsonObject | undefined;
  for (const san of replies) {
    if (!san.includes("x") && !san.includes("=")) continue;
    const reply = chess.move(san, { strict: true });
    const gain = materialGain(reply);
    if (gain > biggestLoss) {
      const recaptures = chess.isAttacked(reply.to, chess.turn())
        ? chess.moves().filter(response => response.includes(`x${reply.to}`))
        : [];
      const recapture = recaptures.find(response => response.includes("=Q")) ?? recaptures[0];
      const recapturedValue = recapture ? pieceValues[reply.promotion ?? reply.piece] : 0;
      const promotionGain = recapture?.includes("=Q") ? pieceValues.q - pieceValues.p : 0;
      const loss = gain - recapturedValue - promotionGain;
      if (loss > biggestLoss) {
        biggestLoss = loss;
        exchange = { reply: san, takes: reply.captured, recapture: recapture ?? null };
      }
    }
    chess.undo();
  }
  return { opponentChecks: checks, immediateMaterialBalance: gained - biggestLoss, ...(exchange && { exchange }) };
}

function moveFacts(chess: Chess, move: Move, lookAhead: boolean): TacticalFacts {
  chess.move(move);
  try {
    if (chess.isCheckmate()) return { san: move.san, outcome: "win by checkmate" };
    if (chess.isDraw()) return { san: move.san, outcome: chess.isStalemate() ? "draw by stalemate" : "draw" };
    const gain = materialGain(move);
    const pattern = positionPattern(chess);
    return {
      san: move.san, materialGain: gain,
      ...(pattern && { resultingPattern: pattern }),
      ...(lookAhead && opponentTactics(chess, gain))
    };
  } finally {
    chess.undo();
  }
}

export function chessBotDecision(chess: Chess, difficulty: BotDifficulty): BotDecision {
  const high = difficulty === "high";
  const candidates = chess.moves({ verbose: true }).map(move => ({
    type: "move",
    payload: { from: move.from, to: move.to, ...(move.promotion && { promotion: move.promotion }) },
    facts: moveFacts(chess, move, high)
  }));
  let choices = candidates;
  if (high) {
    const mates = candidates.filter(({ facts }) => facts.outcome === "win by checkmate");
    const avoidsMate = candidates.filter(({ facts }) => !facts.allowsMateInOne);
    const savesMaterial = avoidsMate.filter(({ facts }) => (facts.immediateMaterialBalance ?? 0) > -pieceValues.n);
    // If the threat is unavoidable, let Clef compare the available defenses.
    choices = [mates, savesMaterial, avoidsMate].find(group => group.length > 0) ?? candidates;
  }
  return {
    instructions: [
      "Win by checkmate: the opposing king is in check with no legal escape. Your king must survive. Take a mate in one first.",
      "Stalemate, repetition, insufficient material and the fifty-move draw are worth half a point.",
      "Weigh captures and promotions using the centipawn values. Defend threatened pieces by moving, guarding, blocking, or taking the attacker.",
      "Use the supplied board patterns when applicable. Prefer saving a piece to giving it away for a check.",
      high ? "Reject moves allowing mate in one whenever an alternative exists. Compare opponent checks and immediateMaterialBalance (your gain less their strongest immediate material gain, allowing one recapture). Prefer a safe king and sound exchanges unless there is a forced win."
        : "Evaluate the current move's material, king safety and resulting pattern."
    ].join(" "),
    state: {
      fen: chess.fen(), sideToMove: sideName(chess.turn()), history: chess.history(),
      pieceValues: { pawn: pieceValues.p, knight: pieceValues.n, bishop: pieceValues.b, rook: pieceValues.r,
        queen: pieceValues.q, king: "cannot be traded; checkmate ends the game" },
      pattern: positionPattern(chess)
    },
    choices
  };
}
