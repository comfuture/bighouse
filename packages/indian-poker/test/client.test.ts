// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { GameClientContext } from "@bighouse/game-sdk/client";
import type { BighouseGameResultDialogElement } from "@bighouse/ui";
import { mountGame } from "../src/client";
import { IndianPokerCanvasRenderer } from "../src/renderer";

function context(finished: boolean): GameClientContext {
  return {
    playerId: "me", version: finished ? 2 : 1, uiRevision: 0, serverTime: 1,
    phase: finished ? "finished" : "active", rematchRequests: [], chatMessages: [],
    room: {
      gameId: "indian-poker", roomId: "room", mode: "default", minPlayers: 2, maxPlayers: 2,
      players: ["me", "bot"].map((playerId, seat) => ({ playerId, seat, connected: true, ready: true, joinedAt: 1 }))
    },
    publicView: {
      phase: finished ? "gameOver" : "betting", round: 1, ante: 5, pot: finished ? 0 : 195, startingChips: 100,
      chips: { me: finished ? 200 : 0, bot: finished ? 0 : 5 }, bets: { me: 100, bot: finished ? 100 : 95 },
      currentBet: 100, toCall: { me: 0, bot: finished ? 0 : 5 }, currentPlayerId: finished ? undefined : "bot",
      raiseCount: 1, maxRaises: 4, availableActions: [], nextRoundRequests: [], deckCount: 50,
      revealed: finished,
      ...(finished ? {
        winnerPlayerId: "me", cards: { me: "AC", bot: "3H" },
        roundResult: { reason: "showdown", round: 1, cards: { me: "AC", bot: "3H" }, pot: 200, isTie: false, winnerPlayerId: "me", chipDelta: { me: 100, bot: -100 } }
      } : {})
    },
    privateView: { seat: 0, opponentPlayerId: "bot", opponentCard: "3H", myCardRevealed: finished, myCard: finished ? "AC" : "hidden", availableActions: [] },
    sendAction: vi.fn(), setReady: vi.fn(), startGame: vi.fn(), restartGame: vi.fn(), addBot: vi.fn(),
    removeBot: vi.fn(), transferHost: vi.fn(), sendChat: vi.fn(), shareRoom: vi.fn(), leaveRoom: vi.fn(),
    requestPlayAgain: vi.fn(), leaveFinishedGame: vi.fn()
  };
}

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); vi.useRealTimers(); });

it("waits for the scheduled pot sweep and final card flip before opening the match result", () => {
  vi.useFakeTimers();
  let flying = false;
  vi.spyOn(IndianPokerCanvasRenderer.prototype, "spawnPotSweep").mockImplementation(() => { flying = true; });
  vi.spyOn(IndianPokerCanvasRenderer.prototype, "hasChipFlights").mockImplementation(() => flying);
  const container = document.createElement("div");
  document.body.append(container);
  const game = mountGame(container, context(false));
  const dialog = container.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
  try {
    const finished = context(true);
    game.update(finished);
    const card = container.querySelector(".is-flipping")!;
    let flipping = true;
    Object.defineProperty(card, "getAnimations", { value: () => flipping ? [{ playState: "running" }] : [] });
    expect(dialog.state.open).toBe(false);
    vi.advanceTimersByTime(300);
    expect(flying).toBe(true);
    game.update({ ...finished, uiRevision: 1 });
    vi.advanceTimersByTime(1_000);
    expect(dialog.state.open).toBe(false);
    flying = false;
    vi.advanceTimersByTime(32);
    expect(dialog.state.open).toBe(false);
    flipping = false;
    vi.advanceTimersByTime(32);
    expect(dialog.state).toMatchObject({ open: true, title: "You Win!" });
  } finally { game.destroy(); }
});

it("cancels a queued final sweep when a rematch starts", () => {
  vi.useFakeTimers();
  const sweep = vi.spyOn(IndianPokerCanvasRenderer.prototype, "spawnPotSweep");
  const container = document.createElement("div");
  const game = mountGame(container, context(false));
  const dialog = container.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
  try {
    game.update(context(true));
    game.update({ ...context(false), version: 3 });
    vi.advanceTimersByTime(1_500);
    expect(sweep).not.toHaveBeenCalled();
    expect(dialog.state.open).toBe(false);
  } finally { game.destroy(); }
});
