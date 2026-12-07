import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import { chessBotDecision } from "../src/bot-decision";

describe("Clef chess tactics", () => {
  const queenAttack = "6k1/5ppp/8/8/1b6/2Q5/5PPP/6K1 w - - 0 1";
  const backRank = "6k1/5ppp/8/8/8/8/1q3PPP/R5K1 w - - 0 1";

  it.each(["medium", "low"] as const)("limits %s to the current move", difficulty => {
    const chess = new Chess(queenAttack);
    const decision = chessBotDecision(chess, difficulty);
    expect(decision.state.pieceValues).toMatchObject({ pawn: 100, knight: 320, bishop: 330, rook: 500, queen: 900 });
    expect(decision.choices.map(c => c.facts!.san)).toEqual(chess.moves());
    expect(decision.choices.find(c => c.facts?.san === "Qxb4")?.facts).toMatchObject({ san: "Qxb4", materialGain: 330, variation: ["Qxb4"] });
    for (const { facts } of decision.choices) {
      expect(facts).not.toHaveProperty("opponentChecks");
      expect(facts).not.toHaveProperty("immediateMaterialBalance");
    }
  });

  it("keeps a sound capture and removes a queen move onto the bishop's diagonal", () => {
    const chess = new Chess(queenAttack);
    const moves = chessBotDecision(chess, "high").choices.map(c => c.facts!.san);
    expect(moves).toContain("Qxb4");
    expect(moves).not.toContain("Qa3");
    expect(chess.fen()).toBe(queenAttack);
  });

  it("distinguishes a legal recapture from a pinned defender", () => {
    const free = new Chess("6k1/5pp1/8/8/8/1b6/R3R2P/4K3 w - - 0 1");
    const pinned = new Chess("4r1k1/5pp1/8/8/8/1b6/R3R2P/4K3 w - - 0 1");
    const freeChoices = chessBotDecision(free, "high").choices;
    expect(freeChoices.find(c => c.facts!.san === "h3")?.facts).toMatchObject({
      immediateMaterialBalance: -170, exchange: { reply: "Bxa2", recapture: "Rxa2" }
    });
    expect(chessBotDecision(pinned, "high").choices.some(c => c.facts!.san === "h3")).toBe(false);
  });

  it("reports opponent checks and avoids mate in one while a defense exists", () => {
    const chess = new Chess(backRank);
    const choices = chessBotDecision(chess, "high").choices;
    expect(choices.find(c => c.facts!.san === "Re1")?.facts?.opponentChecks).toContain("Qxf2+");
    expect(choices.some(c => c.facts!.san === "Rb1")).toBe(false);
    chess.move("Rb1");
    expect(chess.moves()).toContain("Qxb1#");
    expect(chessBotDecision(new Chess("k7/8/1K6/8/7Q/8/8/8 b - - 0 1"), "high").choices[0]?.facts)
      .toMatchObject({ san: "Kb8", allowsMateInOne: expect.stringMatching(/#$/u) });
  });

  it("prioritizes a mate over material and a stalemate", () => {
    const chess = new Chess("7k/5Q2/6K1/8/8/8/8/8 w - - 0 1");
    expect(chessBotDecision(chess, "high").choices.map(c => c.facts!.san)).toEqual(chess.moves().filter(san => san.endsWith("#")));
    expect(chessBotDecision(chess, "medium").choices.some(c => c.facts?.outcome === "draw by stalemate")).toBe(true);
  });

  it("recognizes double check and presents legal king escapes", () => {
    const chess = new Chess("4r1k1/8/8/8/1b6/8/8/R3K3 w - - 0 1");
    const decision = chessBotDecision(chess, "medium");
    expect(decision.state.pattern).toContain("Double check on White");
    expect(decision.choices.map(({ payload }) => payload.from)).toEqual(chess.moves().map(() => "e1"));
  });

  it("recognizes a trébuchet for either side to move and a move that creates it", () => {
    const position = "8/8/8/3pK3/2kP4/8/8/8";
    for (const [turn, side] of [["w", "White"], ["b", "Black"]]) {
      expect(chessBotDecision(new Chess(`${position} ${turn} - - 0 1`), "medium").state.pattern)
        .toContain(`Trébuchet (mutual zugzwang): ${side} must give up`);
    }
    const before = new Chess("8/8/8/3p1K2/2kP4/8/8/8 w - - 0 1");
    expect(chessBotDecision(before, "high").choices.find(c => c.facts!.san === "Ke5")?.facts?.resultingPattern)
      .toContain("Black must give up");
    const sparePawn = new Chess("8/8/8/3pK3/2kP4/8/P7/8 w - - 0 1");
    expect(chessBotDecision(sparePawn, "medium").state.pattern).toBeUndefined();
  });

  it("identifies direct opposition without declaring a forced loss", () => {
    const chess = new Chess("8/8/4k3/8/4K3/8/P7/8 w - - 0 1");
    expect(chessBotDecision(chess, "medium").state.pattern).toContain("Direct opposition");
  });
});

describe("verified chess variations", () => {
  it.each([
    ["r3k3/8/8/1N6/8/8/4K3/8 w - - 0 1", "Nc7+", "Nxa8"],
    ["8/4k3/8/8/1n6/8/8/R3K3 b - - 0 1", "Nc2+", "Nxa1"]
  ])("replays the king-rook fork and scores it for the moving side in %s", (fen, fork, capture) => {
    const chess = new Chess(fen);
    const decision = chessBotDecision(chess, "high");
    const best = decision.verification!.rank([decision.choices.find(c => c.facts?.san !== fork)!], "defend")[0]!;
    const choice = decision.choices.find(c => c.facts?.san === fork)!;
    expect(best.payload).toEqual(choice.payload);
    const facts = choice.facts!;
    expect(facts.knightForkTargets).toHaveLength(2);
    expect(facts.variation).toEqual([fork, expect.any(String), capture]);
    expect(facts.scoreChange).toBeGreaterThan(0);
    expect(chess.fen()).toEqual(fen);
    for (const san of facts.variation as string[]) chess.move(san, { strict: true });
    expect(chess.isInsufficientMaterial()).toBe(true);
    expect(facts.scoreAfter).toBe(0);
  });

  it("confirms a mate in two against every legal reply and identifies the interposition", () => {
    const chess = new Chess("6k1/5ppp/8/8/8/8/1q3PPP/R5K1 w - - 0 1");
    const decision = chessBotDecision(chess, "high");
    const ranked = decision.verification!.rank([], "defend");
    const mate = decision.choices.find(c => c.facts?.san === "Ra8+")!;
    expect(ranked.map(c => c.payload)).toEqual([mate.payload]);
    expect(mate.facts).toMatchObject({ variation: ["Ra8+", "Qb8", "Rxb8#"], responses: ["Qb8 (interpose)"] });
    chess.move("Ra8+");
    for (const reply of chess.moves()) {
      chess.move(reply);
      expect(chess.moves().some(move => move.endsWith("#"))).toBe(true);
      chess.undo();
    }
  });

  it("distinguishes capturing the checker, interposing and moving the king", () => {
    const decision = chessBotDecision(new Chess("4r1k1/8/8/1B6/8/8/3R4/4K3 w - - 0 1"), "medium");
    const response = (san: string) => decision.choices.find(c => c.facts?.san === san)?.facts?.checkResponse;
    expect(response("Bxe8")).toBe("capture the checker");
    expect(response("Re2")).toBe("interpose");
    expect(response("Kf1")).toBe("king escape");
  });

  it("preserves repetition history and stops a projected line at a draw", () => {
    const chess = new Chess();
    for (const san of ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1"]) chess.move(san);
    const history = chess.history();
    const decision = chessBotDecision(chess, "high");
    expect(decision.choices.find(c => c.facts?.san === "Ng8")?.facts)
      .toMatchObject({ outcome: "draw", scoreAfter: 0, variation: ["Ng8"] });
    expect(chess.history()).toEqual(history);
    expect(chess.isThreefoldRepetition()).toBe(false);
  });
});
