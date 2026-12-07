import { afterEach, describe, expect, it, vi } from "vitest";
import type { GameClientActions, GameClientChatMessage, GameClientSnapshot } from "@bighouse/game-sdk/client";
import {
  BighouseGameChatElement,
  BighouseGameControlsElement,
  BighouseGameModalElement,
  BighouseGameResultDialogElement,
  BighouseRoomControlsElement,
  createGameUi,
  registerBighouseUi
} from "../src";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("@bighouse/ui", () => {
  it("registers custom elements idempotently", () => {
    expect(() => {
      registerBighouseUi();
      registerBighouseUi();
    }).not.toThrow();
    expect(customElements.get("bighouse-room-controls")).toBe(BighouseRoomControlsElement);
    expect(customElements.get("bighouse-game-controls")).toBe(BighouseGameControlsElement);
    expect(customElements.get("bighouse-game-chat")).toBe(BighouseGameChatElement);
  });

  it("derives waiting controls and emits composed commands without interpolating player markup", () => {
    registerBighouseUi();
    const controls = document.createElement("bighouse-room-controls") as BighouseRoomControlsElement;
    document.body.append(controls);
    controls.snapshot = snapshot({ displayName: "<img src=x onerror=alert(1)>" });
    const root = controls.shadowRoot!;
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain("<img src=x onerror=alert(1)>");
    const start = [...root.querySelectorAll("button")].find((button) => button.textContent === "Start game")!;
    expect(start.disabled).toBe(false);
    const listener = vi.fn();
    document.body.addEventListener("bighouse-start-game", listener);
    start.click();
    expect(listener).toHaveBeenCalledOnce();
    expect((listener.mock.calls[0]?.[0] as CustomEvent).composed).toBe(true);
  });

  it("separates lobby utilities and batches bot players through the settings panel", async () => {
    registerBighouseUi();
    const controls = document.createElement("bighouse-room-controls") as BighouseRoomControlsElement;
    document.body.append(controls);
    const initial = snapshot();
    controls.snapshot = {
      ...initial,
      room: {
        ...initial.room,
        maxPlayers: 5,
        players: [
          ...initial.room.players,
          { playerId: "bot_1", displayName: "Bot 1", seat: 2, connected: true, ready: true, joinedAt: 3, kind: "bot", botDifficulty: "medium" }
        ]
      }
    };
    const root = controls.shadowRoot!;
    const share = root.querySelector<HTMLButtonElement>("[aria-label='Share room']")!;
    const leave = root.querySelector<HTMLButtonElement>("[aria-label='Leave']")!;
    const remove = root.querySelector<HTMLButtonElement>("[aria-label='Remove Bot 1 from room']")!;
    expect(share.closest(".bh-room-navigation")).not.toBeNull();
    expect(leave.closest(".bh-room-navigation")).not.toBeNull();
    expect(leave.textContent).toContain("Leave");
    expect(remove.textContent).not.toContain("Remove");
    expect(remove.querySelector("svg")).not.toBeNull();
    expect(root.querySelector(".bh-start-game")).not.toBeNull();

    const listener = vi.fn();
    controls.addEventListener("bighouse-add-bot", listener);
    root.querySelector<HTMLButtonElement>(".bh-add-bots-trigger")!.click();
    const difficulty = root.querySelector<HTMLSelectElement>("[aria-label='Bot difficulty']")!;
    const count = root.querySelector<HTMLSelectElement>("[aria-label='Bot player count']")!;
    expect([...count.options].map((option) => option.value)).toEqual(["1", "2"]);
    difficulty.value = "high";
    difficulty.dispatchEvent(new Event("change", { bubbles: true }));
    count.value = "2";
    count.dispatchEvent(new Event("change", { bubbles: true }));
    expect(root.querySelector<HTMLButtonElement>(".bh-confirm-bots")?.textContent).toBe("Add 2 bot players");
    root.querySelector<HTMLFormElement>(".bh-bot-panel")!.requestSubmit();

    expect(listener).toHaveBeenCalledOnce();
    expect((listener.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ difficulty: "high", count: 2 });
    expect((listener.mock.calls[0]?.[0] as CustomEvent).composed).toBe(true);
    await Promise.resolve();
    expect(root.activeElement).toBe(root.querySelector(".bh-start-game"));
  });

  it("returns focus to the bot launcher when the settings panel is dismissed", async () => {
    registerBighouseUi();
    const controls = document.createElement("bighouse-room-controls") as BighouseRoomControlsElement;
    document.body.append(controls);
    controls.snapshot = snapshot();
    const root = controls.shadowRoot!;

    root.querySelector<HTMLButtonElement>(".bh-add-bots-trigger")!.click();
    await Promise.resolve();
    expect(root.activeElement).toBe(root.querySelector("[aria-label='Bot difficulty']"));

    root.querySelector<HTMLButtonElement>("[aria-label='Close bot settings']")!.click();
    await Promise.resolve();
    expect(root.activeElement).toBe(root.querySelector(".bh-add-bots-trigger"));
  });

  it("hides the bot count selector when exactly one player slot remains", () => {
    registerBighouseUi();
    const controls = document.createElement("bighouse-room-controls") as BighouseRoomControlsElement;
    document.body.append(controls);
    const initial = snapshot();
    controls.snapshot = { ...initial, room: { ...initial.room, maxPlayers: initial.room.players.length + 1 } };
    controls.shadowRoot!.querySelector<HTMLButtonElement>(".bh-add-bots-trigger")!.click();
    expect(controls.shadowRoot!.querySelector("[aria-label='Bot player count']")).toBeNull();
    expect(controls.shadowRoot!.querySelector<HTMLButtonElement>(".bh-confirm-bots")?.textContent).toBe("Add bot player");
  });

  it("closes the chat when Enter is pressed with nothing typed, without sending", async () => {
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    document.body.append(chat);
    const sent = vi.fn();
    chat.addEventListener("bighouse-chat-send", sent);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    expect(chat.open).toBe(true);

    const form = chat.shadowRoot!.querySelector("form")!;
    chat.shadowRoot!.querySelector("input")!.value = "   ";
    form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    expect(chat.open).toBe(false);
    expect(sent).not.toHaveBeenCalled();
    chat.remove();
  });

  it("opens chat with desktop Enter, focuses the input, sends once, and closes with Escape", async () => {
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    document.body.append(chat);
    const sent = vi.fn();
    chat.addEventListener("bighouse-chat-send", sent);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    expect(chat.open).toBe(true);
    const input = chat.shadowRoot!.querySelector("input")!;
    expect(chat.shadowRoot!.activeElement).toBe(input);
    input.value = "hello";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    chat.messages = [{
      scope: "room",
      visibility: "public",
      playerId: "guest",
      displayName: "Guest",
      body: "incoming",
      createdAt: 1
    }];
    await Promise.resolve();
    const updatedInput = chat.shadowRoot!.querySelector("input")!;
    expect(updatedInput).toBe(input);
    expect(updatedInput.value).toBe("hello");
    expect(updatedInput.selectionStart).toBe(2);
    expect(chat.shadowRoot!.activeElement).toBe(updatedInput);
    chat.shadowRoot!.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: chat.shadowRoot!.querySelector("button") }));
    expect(sent).not.toHaveBeenCalled();
    updatedInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    chat.shadowRoot!.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: chat.shadowRoot!.querySelector("button") }));
    expect(sent).toHaveBeenCalledOnce();
    updatedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(chat.open).toBe(false);
  });

  it("dismisses the expanded composer with a visible close control", async () => {
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    document.body.append(chat);
    chat.open = true;
    await Promise.resolve();
    const close = chat.shadowRoot!.querySelector<HTMLButtonElement>("[aria-label='Close chat']");
    expect(close).not.toBeNull();
    const input = chat.shadowRoot!.querySelector<HTMLInputElement>("input")!;
    input.value = "unfinished";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    close!.click();
    expect(chat.open).toBe(false);
    chat.open = true;
    await Promise.resolve();
    expect(chat.shadowRoot!.querySelector<HTMLInputElement>("input")?.value).toBe("unfinished");
  });

  it("opens chat from the shared desktop control and returns focus after closing", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const initial = { ...snapshot(), phase: "active" as const };
    const ui = createGameUi(host, initial, actionSpies());
    const controls = host.querySelector("bighouse-game-controls") as BighouseGameControlsElement;
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    const trigger = controls.chatTrigger!;
    trigger.focus();
    trigger.click();
    await Promise.resolve();
    expect(document.activeElement).toBe(chat);
    expect(controls.chatTrigger?.hidden).toBe(true);

    chat.shadowRoot!.querySelector<HTMLButtonElement>("[aria-label='Close chat']")!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(controls);

    host.tabIndex = -1;
    host.focus();
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    expect(document.activeElement).toBe(chat);
    ui.destroy();
  });

  it("keeps chat available from the waiting room on desktop and mobile", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const ui = createGameUi(host, snapshot(), actionSpies());
    const roomControls = host.querySelector("bighouse-room-controls") as BighouseRoomControlsElement;
    const gameControls = host.querySelector("bighouse-game-controls") as BighouseGameControlsElement;
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    const trigger = roomControls.chatTrigger;

    expect(chat.enabled).toBe(true);
    expect(trigger).not.toBeNull();
    expect(gameControls.hidden).toBe(true);
    expect(gameControls.shadowRoot!.childElementCount).toBe(0);
    trigger!.click();
    await Promise.resolve();
    expect(chat.open).toBe(true);
    expect(document.activeElement).toBe(chat);

    chat.shadowRoot!.querySelector<HTMLButtonElement>("[aria-label='Close chat']")!.click();
    await Promise.resolve();
    expect(document.activeElement).toBe(roomControls);
    ui.destroy();
  });

  it("keeps compact game controls over the active surface and pauses chat during interruptions", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const actions = actionSpies();
    const initial = { ...snapshot(), phase: "active" as const };
    const ui = createGameUi(host, initial, actions);
    const lobby = host.querySelector("bighouse-room-controls") as BighouseRoomControlsElement;
    const controls = host.querySelector("bighouse-game-controls") as BighouseGameControlsElement;

    expect(lobby.shadowRoot!.childElementCount).toBe(0);
    expect(lobby.hidden).toBe(true);
    expect(controls.hidden).toBe(false);
    expect(controls.shadowRoot!.querySelectorAll(".bh-game-control")).toHaveLength(3);
    expect(controls.chatTrigger?.hidden).toBe(false);
    controls.shadowRoot!.querySelector<HTMLButtonElement>("[aria-label='Leave game']")!.click();
    expect(actions.leaveRoom).toHaveBeenCalledOnce();

    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    chat.open = true;
    await Promise.resolve();
    expect(document.activeElement).toBe(chat);
    ui.update({
      ...initial,
      version: 2,
      room: {
        ...initial.room,
        activeInterruption: {
          reason: "player_left",
          playerId: "guest",
          displayName: "Guest",
          hostPlayerId: "host",
          createdAt: 2
        }
      }
    });
    expect(chat.enabled).toBe(false);
    expect(chat.open).toBe(false);
    expect(controls.hidden).toBe(true);
    expect(controls.shadowRoot!.childElementCount).toBe(0);
    const interruptionControls = host.querySelector("bighouse-room-controls") as BighouseRoomControlsElement;
    expect(interruptionControls.shadowRoot!.querySelector("[data-room-action='fullscreen']")).not.toBeNull();
    expect(interruptionControls.shadowRoot!.querySelector(".bh-room-navigation.has-fullscreen")).not.toBeNull();
    await Promise.resolve();
    expect(document.activeElement).toBe(interruptionControls);
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(chat.open).toBe(false);
    ui.destroy();
  });

  it("forwards the fullscreen control request through the game host", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const enabledDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    const requestDescriptor = Object.getOwnPropertyDescriptor(document.documentElement, "requestFullscreen");
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      value: vi.fn(() => Promise.resolve())
    });

    try {
      const ui = createGameUi(host, { ...snapshot(), phase: "active" }, actionSpies());
      const listener = vi.fn();
      host.addEventListener("bighouse-toggle-fullscreen", listener);
      const controls = host.querySelector("bighouse-game-controls") as BighouseGameControlsElement;
      const fullscreen = controls.shadowRoot!.querySelector<HTMLButtonElement>("[data-game-control='fullscreen']")!;
      expect(fullscreen.disabled).toBe(false);
      fullscreen.focus();
      fullscreen.click();

      expect(listener).toHaveBeenCalledOnce();
      expect((listener.mock.calls[0]?.[0] as CustomEvent).composed).toBe(true);
      document.dispatchEvent(new Event("fullscreenerror"));
      await Promise.resolve();
      expect(document.activeElement).toBe(controls);
      ui.destroy();
    } finally {
      if (enabledDescriptor) Object.defineProperty(document, "fullscreenEnabled", enabledDescriptor);
      else Reflect.deleteProperty(document, "fullscreenEnabled");
      if (requestDescriptor) Object.defineProperty(document.documentElement, "requestFullscreen", requestDescriptor);
      else Reflect.deleteProperty(document.documentElement, "requestFullscreen");
    }
  });

  it("keeps the legacy addBot signature alongside the optional batched API", () => {
    const actions = actionSpies();
    actions.addBot("high", "Custom Bot");
    actions.addBots?.("medium", 2, "Team Bot");
    expect(actions.addBot).toHaveBeenCalledWith("high", "Custom Bot");
    expect(actions.addBots).toHaveBeenCalledWith("medium", 2, "Team Bot");
  });

  it("keeps chess moves out of chat and does not refocus during game-only updates", async () => {
    const host = document.createElement("div");
    const gameControl = document.createElement("button");
    gameControl.textContent = "Game control";
    host.append(gameControl);
    document.body.append(host);
    const initial = {
      ...snapshot(),
      phase: "active" as const,
      publicView: { history: [] }
    };
    const ui = createGameUi(host, initial, actionSpies());
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    chat.open = true;
    await Promise.resolve();
    const originalInput = chat.shadowRoot!.querySelector("input");
    gameControl.focus();

    ui.update({
      ...initial,
      version: 2,
      uiRevision: 2,
      publicView: { history: ["e4"] }
    });
    await Promise.resolve();

    expect(chat.shadowRoot!.querySelector("input")).toBe(originalInput);
    expect(document.activeElement).toBe(gameControl);
    expect(chat.shadowRoot!.querySelector("[role='log']")?.textContent).not.toContain("e4");
    expect(chat.shadowRoot!.querySelector("[role='log']")?.textContent).not.toContain("Moves");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(chat.shadowRoot!.activeElement).toBe(originalInput);
    ui.destroy();
  });

  it("does not extend chat visibility for duplicate snapshots", async () => {
    vi.useFakeTimers();
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    document.body.append(chat);
    chat.messages = chatHistory(1, 0);

    await vi.advanceTimersByTimeAsync(59_000);
    chat.messages = chatHistory(1, 0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(true);
  });

  it("defers inactivity dismissal while text composition is active", async () => {
    vi.useFakeTimers();
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    document.body.append(chat);
    chat.open = true;
    await Promise.resolve();
    const input = chat.shadowRoot!.querySelector<HTMLInputElement>("input")!;
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.open).toBe(true);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(false);

    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(true);
  });

  it("resets inactivity on receive and input, then fades away after one minute", async () => {
    vi.useFakeTimers();
    registerBighouseUi();
    const chat = document.createElement("bighouse-game-chat") as BighouseGameChatElement;
    const gameControl = document.createElement("button");
    gameControl.textContent = "Game control";
    document.body.append(chat, gameControl);
    chat.messages = chatHistory(1, 0);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(false);

    chat.messages = chatHistory(2, 0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(false);

    chat.open = true;
    await Promise.resolve();
    const input = chat.shadowRoot!.querySelector<HTMLInputElement>("input")!;
    input.value = "draft";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(chat.open).toBe(true);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(true);

    chat.messages = chatHistory(3, 0);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(false);
    await vi.advanceTimersByTimeAsync(280);
    expect(chat.open).toBe(true);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-visible")).toBe(true);

    gameControl.focus();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-fading")).toBe(true);
    await vi.advanceTimersByTimeAsync(280);
    expect(chat.open).toBe(false);
    expect(chat.shadowRoot!.querySelector(".bh-chat")?.classList.contains("is-visible")).toBe(false);
    expect(document.activeElement).toBe(gameControl);

    chat.open = true;
    await Promise.resolve();
    expect(chat.shadowRoot!.querySelector<HTMLInputElement>("input")?.value).toBe("draft");
  });

  it("counts unread messages after capped histories on the shared chat control", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const initial = { ...snapshot(), phase: "active" as const, chatMessages: chatHistory(200, 0) };
    const ui = createGameUi(host, initial, actionSpies());
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    const controls = host.querySelector("bighouse-game-controls") as BighouseGameControlsElement;
    expect(controls.chatTrigger?.getAttribute("aria-label")).toBe("Open chat");
    ui.update({ ...initial, version: 2, chatMessages: chatHistory(200, 1) });
    expect(controls.chatTrigger?.getAttribute("aria-label")).toBe("Open chat, 1 unread");
    ui.update({ ...initial, version: 3, chatMessages: chatHistory(200, 2) });
    expect(controls.chatTrigger?.getAttribute("aria-label")).toBe("Open chat, 2 unread");
    chat.open = true;
    expect(chat.shadowRoot!.textContent).toContain("overflow-y:auto; pointer-events:auto");
    ui.destroy();
  });

  it("preserves focused actions when open dialogs update", async () => {
    registerBighouseUi();
    const modal = document.createElement("bighouse-game-modal") as BighouseGameModalElement;
    const result = document.createElement("bighouse-game-result-dialog") as BighouseGameResultDialogElement;
    document.body.append(modal, result);

    modal.state = { open: true, title: "Paused", message: "Waiting" };
    await Promise.resolve();
    expect((modal.shadowRoot!.activeElement as HTMLElement | null)?.dataset.dialogAction).toBe("primary");
    modal.shadowRoot!.querySelector<HTMLButtonElement>("[data-dialog-action='secondary']")!.focus();
    modal.state = { open: true, title: "Paused", message: "Still waiting" };
    await Promise.resolve();
    expect((modal.shadowRoot!.activeElement as HTMLElement | null)?.dataset.dialogAction).toBe("secondary");

    result.state = { open: true, title: "Victory", message: "Round complete" };
    await Promise.resolve();
    expect((result.shadowRoot!.activeElement as HTMLElement | null)?.dataset.dialogAction).toBe("primary");
    result.state = { open: true, title: "Victory", message: "Rematch requested" };
    await Promise.resolve();
    expect((result.shadowRoot!.activeElement as HTMLElement | null)?.dataset.dialogAction).toBe("primary");
  });

  it("wires the controller and cleans up mounted elements", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const actions = actionSpies();
    const ui = createGameUi(host, snapshot(), actions);
    expect(host.querySelector("bighouse-room-controls")).not.toBeNull();
    expect(host.querySelector("bighouse-game-controls")).not.toBeNull();
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    chat.dispatchEvent(new CustomEvent("bighouse-chat-send", { detail: { body: "hi" }, bubbles: true, composed: true }));
    expect(actions.sendChat).toHaveBeenCalledWith("hi", undefined);
    host.querySelector("bighouse-room-controls")!.dispatchEvent(new CustomEvent("bighouse-add-bot", {
      detail: { difficulty: "high", count: 2 },
      bubbles: true,
      composed: true
    }));
    expect(actions.addBots).toHaveBeenCalledWith("high", 2);
    ui.setResult({ open: true, title: "Victory", message: "Round complete" });
    ui.destroy();
    expect(host.children).toHaveLength(0);
  });

  it("keeps the board accessible until the final presentation completes, then opens with the latest rematch state", async () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const ui = createGameUi(host, snapshot(), actionSpies());
    const dialog = host.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
    const result = { open: true, title: "Victory", message: "Play again?" };
    let finished = false;
    ui.setResult(result, () => finished);
    ui.setResult({ ...result, primaryDisabled: true });
    vi.advanceTimersByTime(500);
    expect(dialog.state.open).toBe(false);
    expect(dialog.shadowRoot!.querySelector('[role="dialog"]')!.getAttribute("aria-hidden")).toBe("true");
    finished = true;
    vi.advanceTimersToNextFrame();
    await Promise.resolve();
    expect(dialog.state).toEqual({ ...result, primaryDisabled: true });
    ui.destroy();
  });

  it("gives a live static finish viewing time but opens an already finished room immediately", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    const active = { ...snapshot(), phase: "active" as const };
    const finished = { ...active, phase: "finished" as const };
    const ui = createGameUi(host, active, actionSpies());
    const dialog = host.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
    const result = { open: true, title: "Draw", message: "" };
    ui.update(finished);
    ui.setResult(result);
    vi.advanceTimersByTime(600);
    ui.update(finished);
    ui.setResult(result);
    expect(dialog.state.open).toBe(false);
    vi.advanceTimersByTime(250);
    expect(dialog.state.open).toBe(true);
    ui.destroy();
    const joined = createGameUi(host, finished, actionSpies());
    joined.setResult(result);
    expect(host.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!.state.open).toBe(true);
    joined.destroy();
  });

  it("cancels pending results on rematch and teardown", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    const ui = createGameUi(host, snapshot(), actionSpies());
    const dialog = host.querySelector<BighouseGameResultDialogElement>("bighouse-game-result-dialog")!;
    const result = { open: true, title: "Victory", message: "" };
    ui.setResult(result, () => false);
    ui.setResult({ ...result, open: false });
    vi.advanceTimersByTime(600);
    expect(dialog.state.open).toBe(false);
    let finished = false;
    ui.setResult(result, () => finished);
    ui.destroy();
    finished = true;
    vi.advanceTimersByTime(600);
    expect(dialog.state.open).toBe(false);
  });

  it("limits legacy addBot consumers to single additions without partial batches", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const { addBots: _addBots, ...actions } = actionSpies();
    const ui = createGameUi(host, snapshot(), actions);
    const controls = host.querySelector("bighouse-room-controls") as BighouseRoomControlsElement;
    controls.shadowRoot!.querySelector<HTMLButtonElement>(".bh-add-bots-trigger")!.click();
    expect(controls.shadowRoot!.querySelector("[aria-label='Bot player count']")).toBeNull();

    controls.dispatchEvent(new CustomEvent("bighouse-add-bot", {
      detail: { difficulty: "low", count: 2 },
      bubbles: true,
      composed: true
    }));

    expect(actions.addBot).toHaveBeenCalledOnce();
    expect(actions.addBot).toHaveBeenCalledWith("low");
    ui.destroy();
  });
});

describe("shared team chat", () => {
  function createTeamChat() {
    registerBighouseUi();
    const host = document.createElement("div");
    document.body.append(host);
    const initial: GameClientSnapshot = { ...snapshot(), phase: "active" };
    initial.room = { ...initial.room, teams: [{ teamId: "A", displayName: "팀 A", playerIds: ["host", "guest"] }] };
    const actions = { ...actionSpies(), sendTeamChat: vi.fn() };
    const ui = createGameUi(host, initial, actions);
    const chat = host.querySelector("bighouse-game-chat") as BighouseGameChatElement;
    chat.open = true;
    const input = chat.shadowRoot!.querySelector<HTMLInputElement>("input")!;
    const channel = chat.shadowRoot!.querySelector<HTMLSelectElement>("select")!;
    const select = (value: string) => { channel.value = value; channel.dispatchEvent(new Event("change", { bubbles: true })); };
    const type = (value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
    const submit = () => chat.shadowRoot!.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    return { initial, actions, ui, chat, input, channel, select, type, submit };
  }

  it("sends through the selected channel and isolates public and team drafts", () => {
    const { actions, ui, channel, input, select, type, submit } = createTeamChat();
    expect(channel.hidden).toBe(false);
    expect([...channel.options].map((entry) => entry.textContent)).toEqual(["전체", "우리 팀"]);
    type("public draft");
    select("team");
    expect(input.value).toBe("");
    type("private strategy");
    select("public");
    expect(input.value).toBe("public draft");
    select("team");
    expect(input.value).toBe("private strategy");
    submit();
    expect(actions.sendTeamChat).toHaveBeenCalledWith("private strategy");
    expect(actions.sendChat).not.toHaveBeenCalled();
    select("public"); submit();
    expect(actions.sendChat).toHaveBeenCalledWith("public draft", undefined);
    ui.destroy();
  });

  it("preserves the channel, draft, focused input and active composition during snapshots", async () => {
    const { initial, ui, chat, input, channel, select, type, submit, actions } = createTeamChat();
    await Promise.resolve();
    select("team"); type("중앙으로");
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    ui.update({ ...initial, version: 2, chatMessages: [{ id: "team-1", scope: "room", visibility: "team", teamId: "A", playerId: "guest", body: "좋아", createdAt: 1 }] });
    expect(chat.shadowRoot!.querySelector("input")).toBe(input);
    expect(chat.shadowRoot!.activeElement).toBe(input);
    expect(channel.value).toBe("team");
    expect(input.value).toBe("중앙으로");
    submit();
    expect(actions.sendTeamChat).not.toHaveBeenCalled();
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    submit();
    expect(actions.sendTeamChat).toHaveBeenCalledWith("중앙으로");
    ui.destroy();
  });

  it("clears an old team draft and never falls back to public when the capability disappears", () => {
    const { initial, ui, input, channel, chat, select, type, submit, actions } = createTeamChat();
    select("team"); type("secret plan");
    ui.update({ ...initial, room: { ...initial.room, teams: [] } });
    expect(channel.hidden).toBe(true);
    expect(channel.value).toBe("public");
    expect(input.value).toBe("");
    submit();
    chat.dispatchEvent(new CustomEvent("bighouse-team-chat-send", { detail: { body: "stale", teamId: "A" } }));
    expect(actions.sendTeamChat).not.toHaveBeenCalled();
    expect(actions.sendChat).not.toHaveBeenCalled();
    ui.update(initial);
    select("team");
    expect(input.value).toBe("");
    ui.destroy();
  });

  it("resets team drafts when membership changes, including an in-progress IME commit", async () => {
    const { initial, ui, input, channel, select, type, submit, actions } = createTeamChat();
    select("team"); type("비밀");
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    ui.update({ ...initial, room: { ...initial.room, teams: [{ teamId: "A", displayName: "팀 A", playerIds: ["host", "new-member"] }] } });
    expect(channel.value).toBe("public");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await Promise.resolve();
    type("비밀 작전"); submit();
    expect(input.value).toBe("");
    expect(actions.sendChat).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    type("hello"); submit();
    expect(actions.sendChat).toHaveBeenCalledWith("hello", undefined);
    ui.destroy();
  });

  it("requires a team of at least two, supported sending and an active or finished room", () => {
    const { initial, ui, channel } = createTeamChat();
    ui.update({ ...initial, phase: "waiting" });
    expect(channel.hidden).toBe(true);
    ui.update({ ...initial, phase: "finished" });
    expect(channel.hidden).toBe(false);
    ui.update({ ...initial, room: { ...initial.room, activeInterruption: { reason: "player_left", playerId: "guest", hostPlayerId: "host", createdAt: 2 } } });
    expect(channel.hidden).toBe(true);
    ui.update({ ...initial, room: { ...initial.room, teams: [{ teamId: "A", displayName: "A", playerIds: ["host"] }] } });
    expect(channel.hidden).toBe(true);
    ui.destroy();
    const host = document.createElement("div"); document.body.append(host);
    const unsupported = createGameUi(host, initial, actionSpies());
    expect(host.querySelector("bighouse-game-chat")!.shadowRoot!.querySelector<HTMLSelectElement>("select")!.hidden).toBe(true);
    unsupported.destroy();
  });

  it("labels team/private messages and renders untrusted names and bodies only as text", () => {
    const { initial, ui, chat } = createTeamChat();
    ui.update({ ...initial, chatMessages: [
      { id: "team", scope: "room", visibility: "team", teamId: "A", playerId: "guest", displayName: "<img src=x>", body: "<script>secret</script>", createdAt: 1 },
      { id: "private", scope: "room", visibility: "private", playerId: "guest", body: "whisper", createdAt: 2 }
    ] });
    const log = chat.shadowRoot!.querySelector("[role=log]")!;
    expect(log.querySelector(".is-team")!.textContent).toContain("[우리 팀]");
    expect(log.querySelector(".is-private")!.textContent).toContain("[private]");
    expect(log.textContent).toContain("<script>secret</script>");
    expect(log.querySelector("script, img")).toBeNull();
    ui.destroy();
  });
});

function snapshot(overrides?: { displayName?: string }): GameClientSnapshot {
  return {
    playerId: "host",
    version: 1,
    uiRevision: 1,
    serverTime: 1,
    phase: "waiting",
    room: {
      roomId: "room_test",
      gameId: "gomoku",
      mode: "default",
      minPlayers: 2,
      maxPlayers: 4,
      hostPlayerId: "host",
      players: [
        { playerId: "host", displayName: overrides?.displayName ?? "Host", seat: 0, connected: true, ready: false, joinedAt: 1 },
        { playerId: "guest", displayName: "Guest", seat: 1, connected: true, ready: true, joinedAt: 2 }
      ]
    },
    publicView: {},
    privateView: {},
    rematchRequests: [],
    chatMessages: []
  };
}

function actionSpies() {
  const actions = {
    sendAction: vi.fn(),
    setReady: vi.fn(),
    startGame: vi.fn(),
    restartGame: vi.fn(),
    addBot: vi.fn(),
    addBots: vi.fn(),
    removeBot: vi.fn(),
    transferHost: vi.fn(),
    sendChat: vi.fn(),
    shareRoom: vi.fn(),
    leaveRoom: vi.fn(),
    requestPlayAgain: vi.fn(),
    leaveFinishedGame: vi.fn()
  };
  return actions as typeof actions & GameClientActions;
}

function chatHistory(count: number, offset: number): GameClientChatMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `message_${index + offset}`,
    scope: "room",
    visibility: "public",
    playerId: "guest",
    displayName: "Guest",
    body: `Message ${index + offset}`,
    createdAt: index + offset
  }));
}
