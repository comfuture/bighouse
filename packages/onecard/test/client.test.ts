// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { GameClientContext } from "@bighouse/game-sdk/client";
import type { BighouseGameResultDialogElement } from "@bighouse/ui";
import { mountGame } from "../src/client";

function context(finished: boolean): GameClientContext {
  return {
    playerId: "me", version: finished ? 2 : 1, uiRevision: 0, serverTime: 1,
    phase: finished ? "finished" : "active", rematchRequests: [], chatMessages: [],
    room: {
      gameId: "onecard", roomId: "room", mode: "default", minPlayers: 2, maxPlayers: 4,
      players: ["me", "bot"].map((playerId, seat) => ({ playerId, seat, connected: true, ready: true, joinedAt: 1 }))
    },
    publicView: {
      discardPile: finished ? ["4H", "4C"] : ["4H"], deckCount: 15, currentPlayerId: "bot",
      turnDirection: "clockwise", activeAttackCount: 0, eliminatedPlayerIds: [], hasExtraTurn: false,
      hands: { me: { count: 1 }, bot: { count: finished ? 0 : 1 } }, winnerPlayerId: finished ? "bot" : undefined
    },
    privateView: { hand: ["5H"] },
    sendAction: vi.fn(), setReady: vi.fn(), startGame: vi.fn(), restartGame: vi.fn(), addBot: vi.fn(),
    removeBot: vi.fn(), transferHost: vi.fn(), sendChat: vi.fn(), shareRoom: vi.fn(), leaveRoom: vi.fn(),
    requestPlayAgain: vi.fn(), leaveFinishedGame: vi.fn()
  };
}

afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

it("leaves the bot's winning card flight visible until it lands", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const game = mountGame(container, context(false));
  const dialog = container.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
  try {
    const finished = context(true);
    game.update(finished);
    expect(document.querySelector(".flyer-animating")).not.toBeNull();
    expect(dialog.state.open).toBe(false);
    game.update({ ...finished, uiRevision: 1 });
    vi.advanceTimersByTime(400);
    expect(dialog.state.open).toBe(false);
    vi.advanceTimersByTime(800);
    expect(document.querySelector(".flyer-animating")).toBeNull();
    expect(dialog.state).toMatchObject({ open: true, title: "Defeat" });
  } finally { game.destroy(); }
});

it("opens an already finished game immediately", () => {
  const container = document.createElement("div");
  const game = mountGame(container, context(true));
  try {
    expect(container.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!.state.open).toBe(true);
  } finally { game.destroy(); }
});

it("waits for a bankrupt player's drawn cards to be revealed after the flight", () => {
  vi.useFakeTimers();
  const active = context(false);
  active.publicView.currentPlayerId = "me";
  active.publicView.hands = { me: { count: 15 }, bot: { count: 1 } };
  active.privateView = { hand: Array(15).fill("5H") };
  const finished = context(true);
  finished.publicView = {
    ...active.publicView, winnerPlayerId: "bot", eliminatedPlayerIds: ["me"],
    hands: { me: { count: 16 }, bot: { count: 1 } }
  };
  finished.privateView = { hand: [...Array(15).fill("5H"), "9D"] };
  const container = document.createElement("div");
  document.body.append(container);
  const game = mountGame(container, active);
  const dialog = container.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
  try {
    game.update(finished);
    vi.advanceTimersByTime(900);
    expect(document.querySelector(".flyer-animating")).toBeNull();
    expect(container.querySelector(".is-newly-drawn")).not.toBeNull();
    expect(dialog.state.open).toBe(false);
    vi.advanceTimersByTime(800);
    expect(dialog.state.open).toBe(true);
  } finally { game.destroy(); }
});
