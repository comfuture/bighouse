import type { GameClientActions, GameClientSnapshot } from "@bighouse/game-sdk/client";
import {
  BighouseGameChatElement,
  BighouseGameControlsElement,
  BighouseGameModalElement,
  BighouseGameResultDialogElement,
  BighouseRoomControlsElement,
  type GameModalState,
  type GameResultDialogState
} from "./components";
import { registerBighouseUi } from "./register";

export {
  BighouseGameChatElement,
  BighouseGameControlsElement,
  BighouseGameModalElement,
  BighouseGameResultDialogElement,
  BighouseRoomControlsElement,
  registerBighouseUi
};
export type { GameModalState, GameResultDialogState };

export type MountedGameUi = {
  update(snapshot: GameClientSnapshot): void;
  /** Delay opening a live result until its final presentation has finished. */
  setResult(state: GameResultDialogState, presentationComplete?: () => boolean): void;
  setNotice(state: GameModalState): void;
  destroy(): void;
};

export function createGameUi(container: HTMLElement, snapshot: GameClientSnapshot, actions: GameClientActions, options: { theme?: "minimal" | "playful" } = {}): MountedGameUi {
  registerBighouseUi();
  const computedPosition = getComputedStyle(container).position;
  const previousPosition = container.style.position;
  if (computedPosition === "static") container.style.position = "relative";

  const roomControls = document.createElement("bighouse-room-controls") as BighouseRoomControlsElement;
  roomControls.batchBotSupported = Boolean(actions.addBots);
  const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
  const gameControls = document.createElement("bighouse-game-controls") as BighouseGameControlsElement;
  const result = document.createElement("bighouse-game-result-dialog") as BighouseGameResultDialogElement;
  const notice = document.createElement("bighouse-game-modal") as BighouseGameModalElement;
  if (options.theme) for (const component of [roomControls, chat, gameControls, result, notice]) component.setAttribute("data-theme", options.theme);
  container.append(roomControls, chat, gameControls, result, notice);

  const listeners: Array<[HTMLElement, string, EventListener]> = [];
  let currentTeamId: string | undefined;
  const listen = (target: HTMLElement, name: string, listener: EventListener): void => {
    target.addEventListener(name, listener);
    listeners.push([target, name, listener]);
  };
  listen(roomControls, "bighouse-ready-change", ((event: CustomEvent<{ ready: boolean }>) => actions.setReady(event.detail.ready)) as EventListener);
  listen(roomControls, "bighouse-start-game", (() => actions.startGame()) as EventListener);
  listen(roomControls, "bighouse-restart-game", (() => actions.restartGame()) as EventListener);
  listen(roomControls, "bighouse-add-bot", ((event: CustomEvent<{ difficulty: "low" | "medium" | "high"; count: number }>) => {
    if (actions.addBots) {
      actions.addBots(event.detail.difficulty, event.detail.count);
      return;
    }
    actions.addBot(event.detail.difficulty);
  }) as EventListener);
  listen(roomControls, "bighouse-remove-bot", ((event: CustomEvent<{ botPlayerId: string }>) => actions.removeBot(event.detail.botPlayerId)) as EventListener);
  listen(roomControls, "bighouse-transfer-host", ((event: CustomEvent<{ targetPlayerId: string }>) => actions.transferHost(event.detail.targetPlayerId)) as EventListener);
  listen(roomControls, "bighouse-share-room", (() => actions.shareRoom()) as EventListener);
  listen(roomControls, "bighouse-leave-room", (() => actions.leaveRoom()) as EventListener);
  listen(roomControls, "bighouse-chat-open", (() => {
    const trigger = roomControls.chatTrigger;
    if (trigger) chat.openFrom(trigger);
    else chat.open = true;
  }) as EventListener);
  listen(gameControls, "bighouse-leave-room", (() => actions.leaveRoom()) as EventListener);
  listen(gameControls, "bighouse-chat-open", (() => {
    const trigger = gameControls.chatTrigger;
    if (trigger) chat.openFrom(trigger);
    else chat.open = true;
  }) as EventListener);
  listen(chat, "bighouse-chat-open-change", ((event: CustomEvent<{ open: boolean }>) => {
    const chatHadFocus = document.activeElement === chat;
    gameControls.chatState = { open: event.detail.open, unread: chat.unread };
    if (!event.detail.open && chatHadFocus) queueMicrotask(() => gameControls.focusChatTrigger());
  }) as EventListener);
  listen(chat, "bighouse-chat-send", ((event: CustomEvent<{ body: string; targetPlayerId?: string }>) => actions.sendChat(event.detail.body, event.detail.targetPlayerId)) as EventListener);
  listen(chat, "bighouse-team-chat-send", ((event: CustomEvent<{ body: string; teamId: string }>) => {
    if (currentTeamId && currentTeamId === event.detail.teamId) actions.sendTeamChat?.(event.detail.body);
  }) as EventListener);
  listen(result, "bighouse-rematch", (() => actions.requestPlayAgain()) as EventListener);
  listen(result, "bighouse-leave-finished", (() => actions.leaveFinishedGame()) as EventListener);

  let phase = snapshot.phase;
  let resultNotBefore = 0;
  let pendingResult: GameResultDialogState | undefined;
  let resultFrame: number | undefined;
  function cancelPendingResult(): void {
    if (resultFrame !== undefined) cancelAnimationFrame(resultFrame);
    resultFrame = undefined;
    pendingResult = undefined;
  }

  const update = (next: GameClientSnapshot): void => {
    // Give static final boards (including reduced motion) a moment on screen.
    // Longer effects run concurrently with this minimum viewing time.
    if (phase === "active" && next.phase === "finished") resultNotBefore = performance.now() + 800;
    if (next.phase !== "finished") {
      resultNotBefore = 0;
      cancelPendingResult();
    }
    phase = next.phase;
    roomControls.snapshot = next;
    gameControls.snapshot = next;
    chat.enabled = (next.phase === "waiting" || next.phase === "active" || next.phase === "finished") && !next.room.activeInterruption;
    const team = actions.sendTeamChat && (next.phase === "active" || next.phase === "finished") && !next.room.activeInterruption
      ? next.room.teams?.find((entry) => entry.playerIds.includes(next.playerId) && entry.playerIds.length > 1)
      : undefined;
    currentTeamId = team?.teamId;
    chat.teamChannel = team ? { ...team, scopeId: next.room.roomId } : undefined;
    chat.messages = next.chatMessages;
    gameControls.chatState = { open: chat.open, unread: chat.unread };
  };
  update(snapshot);

  return {
    update,
    setResult(state, presentationComplete) {
      if (!state.open || result.state.open) {
        cancelPendingResult();
        result.state = state;
        return;
      }
      pendingResult = state;
      // Keep the latest rematch state without restarting the presentation.
      if (resultFrame !== undefined) return;
      const revealWhenReady = () => {
        if (performance.now() < resultNotBefore || presentationComplete?.() === false) {
          resultFrame = requestAnimationFrame(revealWhenReady);
        } else {
          resultFrame = undefined;
          if (pendingResult) result.state = pendingResult;
          pendingResult = undefined;
        }
      };
      revealWhenReady();
    },
    setNotice(state) { notice.state = state; },
    destroy() {
      cancelPendingResult();
      listeners.forEach(([target, name, listener]) => target.removeEventListener(name, listener));
      roomControls.remove();
      chat.remove();
      gameControls.remove();
      result.remove();
      notice.remove();
      container.style.position = previousPosition;
    }
  };
}
