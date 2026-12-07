import type { BotDecision, BotDifficulty, GameAction, JsonObject } from "@bighouse/game-sdk/server";
import type { Chess, Color, Move, Square } from "chess.js";

import { checkResponse, checkingPieces, continuation, mateScore, pieceValues, positionScore } from "./bot-search";

type TacticalFacts = JsonObject & {
  outcome?: string;
  allowsMateInOne?: string;
  immediateMaterialBalance?: number;
  exchange?: { reply: string; takes?: string | undefined; recapture: string | null };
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
  let exchange: TacticalFacts["exchange"];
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

function moveFacts(chess: Chess, move: Move, high: boolean, before: number, checkers: Square[]) {
  const side = chess.turn();
  chess.move(move);
  try {
    const mate = chess.isCheckmate();
    const draw = !mate && chess.isDraw();
    const outcome = mate ? "win by checkmate" : draw ? chess.isStalemate() ? "draw by stalemate" : "draw" : undefined;
    const gain = materialGain(move);
    const tactics: TacticalFacts = high && !outcome ? opponentTactics(chess, gain) : {};
    const response = checkResponse(move, checkers);
    const pattern = positionPattern(chess);
    const forkTargets = move.piece === "n" ? chess.board().flat().filter(piece =>
      piece && piece.color !== side && ["k", "q", "r"].includes(piece.type) && chess.attackers(piece.square, side).includes(move.to)
    ).map(piece => piece!.type + piece!.square) : [];
    const line = high && !outcome ? continuation(chess, side, 2) : undefined;
    const scoreAfter = mate ? mateScore - 1 : draw ? 0 : line?.score ?? positionScore(chess, side);
    return {
      san: move.san, materialGain: gain, outcome, ...tactics,
      ...(response && { checkResponse: response }),
      ...(forkTargets.length >= 2 && { knightForkTargets: forkTargets }),
      ...(pattern && { resultingPattern: pattern }),
      scoreAfter, scoreChange: scoreAfter - before,
      variation: [move.san, ...(line?.moves ?? [])],
      ...(line?.responses.length && { responses: line.responses })
    };
  } finally {
    chess.undo();
  }
}

export function chessBotDecision(chess: Chess, difficulty: BotDifficulty, allowed?: readonly GameAction[]): BotDecision {
  const high = difficulty === "high";
  const before = positionScore(chess, chess.turn());
  const checkers = checkingPieces(chess);
  const candidates = chess.moves({ verbose: true }).filter(move => !allowed || allowed.some(({ payload }) =>
    payload.from === move.from && payload.to === move.to && payload.promotion === move.promotion
  )).map(move => ({
    type: "move",
    payload: { from: move.from, to: move.to, ...(move.promotion && { promotion: move.promotion }) },
    facts: moveFacts(chess, move, high, before, checkers)
  }));
  let choices = candidates;
  if (high) {
    const mates = candidates.filter(({ facts }) => facts.outcome === "win by checkmate");
    const avoidsMate = candidates.filter(({ facts }) => !facts.allowsMateInOne);
    const savesMaterial = avoidsMate.filter(({ facts }) => facts.scoreAfter >= mateScore - 3 || (facts.immediateMaterialBalance ?? 0) > -pieceValues.n);
    // If the threat is unavoidable, let Clef compare the available defenses.
    choices = [mates, savesMaterial, avoidsMate].find(group => group.length > 0) ?? candidates;
  }
  return {
    verification: {
      strategy: {
        instructions: "Does the side to move have a sound attack, or should it defend or consolidate? Use the legal variations, check responses and score changes.",
        criteria: { attack: "Initiate an attack or win material.", defend: "Answer a threat or improve the position safely." }
      },
      rankProbabilities: difficulty === "high" ? [1, 0, 0] : difficulty === "medium" ? [0.8, 0.2, 0] : [0.7, 0.25, 0.05],
      rank(proposals, strategy) {
        const ranked = choices.map(({ type, payload, facts }) => {
          const attack = facts.materialGain > 0 || facts.knightForkTargets || /[+#]$/u.test(facts.san);
          const index = proposals.findIndex(p => p.payload.from === payload.from && p.payload.to === payload.to && p.payload.promotion === payload.promotion);
          return { move: { type, payload }, score: facts.scoreChange, after: facts.scoreAfter,
            preferred: strategy === (attack ? "attack" : "defend"), proposal: index < 0 ? proposals.length : index };
        }).sort((a, b) => b.score - a.score || Number(b.preferred) - Number(a.preferred) || a.proposal - b.proposal);
        // Preserve a found mating line and avoid a searched mate against us when possible.
        const best = ranked[0]?.after ?? 0;
        return ranked.filter(m => best >= mateScore - 3 ? m.after >= mateScore - 3 : best <= -mateScore + 3 || m.after > -mateScore + 3)
          .map(m => m.move);
      }
    },
    instructions: [
      "Win by checkmate: the opposing king is in check with no legal escape. Your king must survive. Take a mate in one first.",
      "Stalemate, repetition, insufficient material and the fifty-move draw are worth half a point.",
      "Weigh captures and promotions using the centipawn values. Defend threatened pieces by moving, guarding, blocking, or taking the attacker.",
      "Use the supplied board patterns when applicable. Prefer saving a piece to giving it away for a check.",
      high ? "Reject moves allowing mate in one whenever an alternative exists. Compare opponent checks and immediateMaterialBalance (your gain less their strongest immediate material gain, allowing one recapture). Compare the supplied three-ply variations and score changes. The variation uses the worst legal opponent reply and the best examined follow-up. Treat nonterminal scores as estimates."
        : "Evaluate the current move's material, king safety and resulting pattern."
    ].join(" "),
    state: {
      scoreBefore: before, maxPlies: high ? 3 : 1, scorePerspective: "side to move at root; centipawns, signed mate scores near 100000",
      fen: chess.fen(), sideToMove: sideName(chess.turn()), history: chess.history(),
      pieceValues: { pawn: pieceValues.p, knight: pieceValues.n, bishop: pieceValues.b, rook: pieceValues.r,
        queen: pieceValues.q, king: "cannot be traded; checkmate ends the game" },
      pattern: positionPattern(chess)
    },
    choices
  };
}
