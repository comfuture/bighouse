import "./style.css";
import type { GameClientContext, GameClientSnapshot, MountedGameClient } from "@bighouse/game-sdk/client";
import { triggerCardSubmitFeedback, triggerSelectionFeedback } from "@bighouse/game-sdk/feedback";
import { createGameUi, type GameResultDialogState } from "@bighouse/ui";
import { resolveGamblerAnimState } from "./animation";
import { IndianPokerAudioManager } from "./audio";
import { IndianPokerCanvasRenderer } from "./renderer";
import { quickWagers } from "./wagers";
export { gameMetadata } from "./client-metadata";

// ─── View Types ──────────────────────────────────────────────────────────────

export type IndianPokerPhase = "idle" | "betting" | "reveal" | "gameOver";

export type IndianPokerActionName = "bet" | "check" | "call" | "raise" | "double" | "die" | "nextRound";

export type IndianPokerRoundResultView = {
  round: number;
  reason: "showdown" | "fold";
  cards: Record<string, string>;
  winnerPlayerId?: string;
  isTie: boolean;
  pot: number;
  foldedPlayerId?: string;
  chipDelta: Record<string, number>;
};

export type IndianPokerPublicView = {
  roomPhase?: "waiting" | "active" | "finished" | "closed";
  phase: IndianPokerPhase;
  round: number;
  pot: number;
  ante: number;
  startingChips: number;
  currentBet: number;
  chips: Record<string, number>;
  bets: Record<string, number>;
  toCall: Record<string, number>;
  currentPlayerId?: string;
  lastAggressorPlayerId?: string;
  raiseCount: number;
  maxRaises: number;
  availableActions: IndianPokerActionName[];
  nextRoundRequests: string[];
  deckCount: number;
  revealed: boolean;
  roundResult?: IndianPokerRoundResultView;
  cards?: Record<string, string>;
  winnerPlayerId?: string;
};

export type IndianPokerPrivateView = {
  seat: number;
  opponentPlayerId?: string;
  /** The card on the opponent's forehead, which is the only card you may read. */
  opponentCard: string | null;
  /** `"hidden"` until the round opens, then the player's actual card. */
  myCard: string | null | "hidden";
  myCardRevealed: boolean;
  availableActions: IndianPokerActionName[];
};

export type IndianPokerClient = {
  playerId: string;
  publicView: IndianPokerPublicView;
  privateView: IndianPokerPrivateView;
  version: number;
  sendAction(action: { type: string; payload: Record<string, unknown> }): void;
};

export type IndianPokerGameInstance = {
  update(input: Omit<IndianPokerClient, "sendAction">): void;
  isSettlementComplete(): boolean;
  destroy(): void;
};

// ─── Card Rendering ──────────────────────────────────────────────────────────

const SUIT_SYMBOLS: Record<string, string> = { S: "♠", H: "♥", D: "♦", C: "♣" };
const SUIT_NAMES: Record<string, string> = { S: "spades", H: "hearts", D: "diamonds", C: "clubs" };
const TOAST_MS = 2_200;

function isRedSuit(suit: string): boolean {
  return suit === "H" || suit === "D";
}

function describeCard(card: string): string {
  const suit = card.slice(-1);
  return `${card.slice(0, -1)} of ${SUIT_NAMES[suit] ?? suit}`;
}

type CardMotionKind = "none" | "deal" | "flip";

/**
 * A forehead card. `card === null` renders the ornate navy-and-gold card back,
 * which is what a player sees of their own card before the round opens.
 */
function renderCard(card: string | null, label: string, motion: CardMotionKind = "none"): string {
  const motionClass = motion === "deal" ? " is-dealing" : motion === "flip" ? " is-flipping" : "";
  if (!card) {
    return `
      <div class="ip-card is-face-down${motionClass}" role="img" aria-label="${label}: face down">
        <span class="ip-card-back-art" aria-hidden="true"></span>
      </div>
    `;
  }
  const suit = card.slice(-1);
  const rank = card.slice(0, -1);
  const symbol = SUIT_SYMBOLS[suit] ?? suit;
  return `
    <div class="ip-card ${isRedSuit(suit) ? "is-red" : "is-black"}${motionClass}" role="img" aria-label="${label}: ${describeCard(card)}">
      <span class="ip-card-corner" aria-hidden="true">${rank}${symbol}</span>
      <span class="ip-card-rank">${rank}</span>
      <span class="ip-card-suit">${symbol}</span>
    </div>
  `;
}

// ─── Mount ───────────────────────────────────────────────────────────────────

export function mountGame(container: HTMLElement, context: GameClientContext): MountedGameClient {
  const instance = createIndianPokerGame(container, toIndianPokerClient(context));
  // The shared room UI owns seats, ready/start, bots, chat, share, leave, and
  // the match result dialog. This client only renders the table itself.
  const gameUi = createGameUi(container, context, context);
  gameUi.setResult(indianPokerResultDialogState(context));
  return {
    update(nextContext) {
      instance.update(toIndianPokerClient({ ...context, ...nextContext }));
      gameUi.update(nextContext);
      gameUi.setResult(indianPokerResultDialogState(nextContext), instance.isSettlementComplete);
    },
    destroy() {
      gameUi.destroy();
      instance.destroy();
    }
  };
}

function toIndianPokerClient(context: GameClientContext): IndianPokerClient {
  return {
    playerId: context.playerId,
    version: context.version,
    publicView: {
      ...(context.publicView as IndianPokerPublicView),
      roomPhase: context.phase
    },
    privateView: context.privateView as IndianPokerPrivateView,
    sendAction: context.sendAction
  };
}

/** Match-over copy handed to the shared result dialog. */
function indianPokerResultDialogState(context: GameClientSnapshot): GameResultDialogState {
  const publicView = context.publicView as IndianPokerPublicView;
  if (context.phase !== "finished" || !publicView.winnerPlayerId) {
    return { open: false, title: "", message: "" };
  }

  const iWon = publicView.winnerPlayerId === context.playerId;
  const iRequested = context.rematchRequests.includes(context.playerId);
  const opponentRequested = context.rematchRequests.some((playerId) => playerId !== context.playerId);
  const rounds = publicView.round ?? 0;
  return {
    open: true,
    kicker: rounds === 1 ? "1 round played" : `${rounds} rounds played`,
    title: iWon ? "You Win!" : "You Lose",
    message: iRequested
      ? "Waiting for your opponent to accept the rematch."
      : opponentRequested
        ? `Your opponent wants a rematch. Chips reset to ${publicView.startingChips}.`
        : `A rematch resets both stacks to ${publicView.startingChips}.`,
    primaryLabel: iRequested ? "Waiting..." : "Play again",
    secondaryLabel: "Leave",
    primaryDisabled: iRequested
  };
}

export function createIndianPokerGame(container: HTMLElement, client: IndianPokerClient): IndianPokerGameInstance {
  const state = { ...client };
  let previousPublicView: IndianPokerPublicView | null = null;
  /** Chips staked by the bet/raise sizer. Kept local so renders do not reset it. */
  let wager = 0;
  let toast: string | null = null;
  let toastTimer: number | undefined;
  const delayedTimers = new Set<number>();

  let lastOpponentCardRenderKey = "";
  let lastMyCardRenderKey = "";
  let pendingCardMotion: CardMotionKind = "none";

  const audio = new IndianPokerAudioManager();

  const surface = document.createElement("div");
  surface.className = "game-contained-surface indian-poker-game";
  container.replaceChildren(surface);
  surface.innerHTML = `
    <div class="ip-table" data-role="table">
      <div class="ip-top-bar">
        <button type="button" class="ip-mute-toggle" data-role="mute-toggle"></button>
      </div>

      <section class="ip-seat is-opponent" data-role="opponent-seat">
        <div class="ip-seat-figure" data-role="opponent-figure">
          <div class="ip-forehead" data-role="opponent-card"></div>
        </div>
        <div class="ip-seat-meta">
          <span class="ip-seat-name" data-role="opponent-name">Opponent</span>
          <span class="ip-seat-chips" data-role="opponent-chips"></span>
          <span class="ip-seat-wager" data-role="opponent-wager"></span>
        </div>
      </section>

      <section class="ip-pot-zone">
        <div class="ip-round-label" data-role="round-label"></div>
        <div class="ip-pot" data-role="pot">
          <span class="ip-pot-label">POT</span>
          <span class="ip-pot-amount" data-role="pot-amount">0</span>
        </div>
        <div class="ip-toast is-hidden" data-role="toast" aria-live="polite"></div>
      </section>

      <section class="ip-seat is-self" data-role="self-seat">
        <div class="ip-self-row">
          <div class="ip-seat-figure" data-role="self-figure">
            <div class="ip-forehead" data-role="my-card"></div>
          </div>
          <div class="ip-seat-meta">
            <span class="ip-seat-name">You</span>
            <span class="ip-seat-chips" data-role="my-chips"></span>
            <span class="ip-seat-wager" data-role="my-wager"></span>
          </div>
        </div>

        <div class="ip-controls">
          <p class="ip-status" data-role="status" aria-live="polite"></p>

          <div class="ip-sizer is-hidden" data-role="sizer">
            <button type="button" class="ip-step" data-role="wager-down" aria-label="Lower the stake">&minus;</button>
            <label class="ip-sizer-track">
              <span class="ip-sizer-caption" data-role="sizer-caption">Stake</span>
              <input
                type="range"
                class="ip-slider"
                data-role="wager-slider"
                min="1"
                max="1"
                step="1"
                value="1"
                aria-label="Stake amount"
              />
            </label>
            <button type="button" class="ip-step" data-role="wager-up" aria-label="Raise the stake">+</button>
            <output class="ip-sizer-value" data-role="wager-value">0</output>
          </div>

          <div class="ip-quick is-hidden" data-role="quick"></div>

          <div class="ip-actions" data-role="actions">
            <button type="button" class="ip-action is-check" data-role="action-check">Check</button>
            <button type="button" class="ip-action is-primary" data-role="action-bet">Bet</button>
            <button type="button" class="ip-action is-primary" data-role="action-call">Call</button>
            <button type="button" class="ip-action is-double" data-role="action-double">Double</button>
            <button type="button" class="ip-action is-raise" data-role="action-raise">Raise</button>
            <button type="button" class="ip-action is-die" data-role="action-die">Die</button>
          </div>
        </div>
      </section>

      <div class="ip-reveal is-hidden" data-role="reveal" role="dialog" aria-modal="false" aria-label="Round result">
        <div class="ip-reveal-panel">
          <p class="ip-reveal-title" data-role="reveal-title"></p>
          <div class="ip-reveal-cards">
            <div class="ip-reveal-hand">
              <span class="ip-reveal-owner">Opponent</span>
              <div data-role="reveal-opponent-card"></div>
              <span class="ip-reveal-delta" data-role="reveal-opponent-delta"></span>
            </div>
            <span class="ip-reveal-versus" data-role="reveal-versus">vs</span>
            <div class="ip-reveal-hand">
              <span class="ip-reveal-owner">You</span>
              <div data-role="reveal-my-card"></div>
              <span class="ip-reveal-delta" data-role="reveal-my-delta"></span>
            </div>
          </div>
          <p class="ip-reveal-message" data-role="reveal-message"></p>
          <button type="button" class="ip-action is-primary ip-reveal-next" data-role="action-next-round">
            Next Round
          </button>
        </div>
      </div>

    </div>
  `;

  function pick<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = surface.querySelector<T>(selector);
    if (!element) throw new Error(`Failed to mount Indian Poker: missing ${selector}`);
    return element;
  }

  const dom = {
    table: pick("[data-role='table']"),
    muteToggle: pick<HTMLButtonElement>("[data-role='mute-toggle']"),
    opponentSeat: pick("[data-role='opponent-seat']"),
    opponentFigure: pick("[data-role='opponent-figure']"),
    opponentCard: pick("[data-role='opponent-card']"),
    opponentName: pick("[data-role='opponent-name']"),
    opponentChips: pick("[data-role='opponent-chips']"),
    opponentWager: pick("[data-role='opponent-wager']"),
    selfSeat: pick("[data-role='self-seat']"),
    selfFigure: pick("[data-role='self-figure']"),
    myCard: pick("[data-role='my-card']"),
    myChips: pick("[data-role='my-chips']"),
    myWager: pick("[data-role='my-wager']"),
    roundLabel: pick("[data-role='round-label']"),
    pot: pick("[data-role='pot']"),
    potAmount: pick("[data-role='pot-amount']"),
    toast: pick("[data-role='toast']"),
    status: pick("[data-role='status']"),
    sizer: pick("[data-role='sizer']"),
    sizerCaption: pick("[data-role='sizer-caption']"),
    slider: pick<HTMLInputElement>("[data-role='wager-slider']"),
    wagerDown: pick<HTMLButtonElement>("[data-role='wager-down']"),
    wagerUp: pick<HTMLButtonElement>("[data-role='wager-up']"),
    wagerValue: pick("[data-role='wager-value']"),
    quick: pick("[data-role='quick']"),
    actions: pick("[data-role='actions']"),
    check: pick<HTMLButtonElement>("[data-role='action-check']"),
    bet: pick<HTMLButtonElement>("[data-role='action-bet']"),
    call: pick<HTMLButtonElement>("[data-role='action-call']"),
    double: pick<HTMLButtonElement>("[data-role='action-double']"),
    raise: pick<HTMLButtonElement>("[data-role='action-raise']"),
    die: pick<HTMLButtonElement>("[data-role='action-die']"),
    reveal: pick("[data-role='reveal']"),
    revealTitle: pick("[data-role='reveal-title']"),
    revealOpponentCard: pick("[data-role='reveal-opponent-card']"),
    revealOpponentDelta: pick("[data-role='reveal-opponent-delta']"),
    revealVersus: pick("[data-role='reveal-versus']"),
    revealMyCard: pick("[data-role='reveal-my-card']"),
    revealMyDelta: pick("[data-role='reveal-my-delta']"),
    revealMessage: pick("[data-role='reveal-message']"),
    nextRound: pick<HTMLButtonElement>("[data-role='action-next-round']")
  };

  const renderer = new IndianPokerCanvasRenderer({
    surface,
    table: dom.table,
    opponentFigure: dom.opponentFigure,
    selfFigure: dom.selfFigure,
    pot: dom.pot
  });

  function scheduleDelayed(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      delayedTimers.delete(id);
      fn();
    }, ms);
    delayedTimers.add(id);
  }

  function clearSettlement(): void {
    for (const timerId of delayedTimers) window.clearTimeout(timerId);
    delayedTimers.clear();
    renderer.clearChipFlights();
  }

  function unlockAudio(): void {
    void audio.unlock();
  }

  const onFirstGesture = () => {
    unlockAudio();
  };
  surface.addEventListener("pointerdown", onFirstGesture);
  surface.addEventListener("keydown", onFirstGesture);

  function renderMuteButton(): void {
    const muted = audio.muted;
    dom.muteToggle.textContent = muted ? "🔇 음소거" : "🔊 사운드";
    dom.muteToggle.classList.toggle("is-muted", muted);
    dom.muteToggle.setAttribute("aria-label", muted ? "사운드 켜기" : "사운드 음소거");
  }

  dom.muteToggle.addEventListener("click", () => {
    const nowMuted = audio.toggleMute();
    if (!nowMuted) {
      unlockAudio();
    }
    renderMuteButton();
  });

  // ─── Derived Reads ─────────────────────────────────────────────────────────

  function opponentId(): string | undefined {
    return (
      state.privateView.opponentPlayerId ??
      Object.keys(state.publicView.chips ?? {}).find((playerId) => playerId !== state.playerId)
    );
  }

  function isMyTurn(): boolean {
    return state.publicView.roomPhase === "active" && state.publicView.currentPlayerId === state.playerId;
  }

  function myActions(): IndianPokerActionName[] {
    return isMyTurn() ? (state.privateView.availableActions ?? []) : [];
  }

  /** Betting options only; the reveal handshake has its own button. */
  function myBettingActions(): IndianPokerActionName[] {
    return myActions().filter((action) => action !== "nextRound");
  }

  function can(action: IndianPokerActionName): boolean {
    return myActions().includes(action);
  }

  function myChips(): number {
    return state.publicView.chips?.[state.playerId] ?? 0;
  }

  function myToCall(): number {
    return state.publicView.toCall?.[state.playerId] ?? 0;
  }

  /** Highest stake the sizer may offer: a raise also has to cover the call. */
  function maxWager(): number {
    const chips = myChips();
    return myToCall() > 0 ? Math.max(0, chips - myToCall()) : chips;
  }

  // ─── Actions ───────────────────────────────────────────────────────────────

  function send(type: IndianPokerActionName, payload: Record<string, unknown> = {}): void {
    unlockAudio();
    triggerCardSubmitFeedback();
    client.sendAction({ type, payload });
  }

  function setWager(next: number): void {
    const limit = maxWager();
    wager = Math.max(Math.min(next, limit), limit > 0 ? 1 : 0);
    renderSizer();
  }

  dom.wagerDown.addEventListener("click", () => {
    unlockAudio();
    triggerSelectionFeedback();
    setWager(wager - stepSize());
  });
  dom.wagerUp.addEventListener("click", () => {
    unlockAudio();
    triggerSelectionFeedback();
    setWager(wager + stepSize());
  });
  dom.slider.addEventListener("input", () => {
    unlockAudio();
    wager = Number(dom.slider.value);
    renderSizer();
  });
  dom.quick.addEventListener("click", (domEvent) => {
    const button = (domEvent.target as HTMLElement).closest<HTMLButtonElement>("[data-wager]");
    if (!button) return;
    unlockAudio();
    triggerSelectionFeedback();
    setWager(Number(button.dataset.wager));
  });

  dom.check.addEventListener("click", () => can("check") && send("check"));
  dom.call.addEventListener("click", () => can("call") && send("call"));
  dom.double.addEventListener("click", () => can("double") && send("double"));
  dom.die.addEventListener("click", () => can("die") && send("die"));
  dom.bet.addEventListener("click", () => can("bet") && wager > 0 && send("bet", { amount: wager }));
  dom.raise.addEventListener("click", () => can("raise") && wager > 0 && send("raise", { amount: wager }));
  dom.nextRound.addEventListener("click", () => {
    if (state.publicView.nextRoundRequests?.includes(state.playerId)) return;
    send("nextRound");
  });

  /** One ante is a natural nudge for the stake stepper. */
  function stepSize(): number {
    return Math.max(1, state.publicView.ante ?? 1);
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  function render(): void {
    const view = state.publicView;
    const opponent = opponentId();
    const waiting = (view.roomPhase !== "active" && view.roomPhase !== "finished") || view.phase === "idle";

    renderMuteButton();

    dom.roundLabel.textContent = waiting
      ? "Waiting for players"
      : `Round ${view.round} · Ante ${view.ante} · Deck ${view.deckCount}`;
    const displayPot = view.revealed ? (view.roundResult?.pot ?? 0) : (view.pot ?? 0);
    dom.potAmount.textContent = String(displayPot);

    renderOpponent(opponent, waiting);
    renderSelf(waiting);
    renderStatus(waiting);
    renderSizer();
    renderActionRow();
    renderRevealPanel(opponent);
    renderToast();
    syncCanvasScene(opponent, waiting, displayPot);

    pendingCardMotion = "none";
  }

  function syncCanvasScene(opponent: string | undefined, waiting: boolean, displayPot: number): void {
    const view = state.publicView;
    const phase = waiting ? "idle" : view.phase;
    const roundResult = view.roundResult;

    const opponentState = resolveGamblerAnimState({
      phase,
      playerId: opponent,
      currentPlayerId: view.currentPlayerId,
      lastAggressorPlayerId: view.lastAggressorPlayerId,
      toCall: opponent ? (view.toCall?.[opponent] ?? 0) : 0,
      chips: opponent ? (view.chips?.[opponent] ?? 0) : 0,
      pot: displayPot,
      ante: view.ante,
      roundWinnerPlayerId: roundResult?.winnerPlayerId,
      foldedPlayerId: roundResult?.foldedPlayerId,
      isTie: roundResult?.isTie,
      matchWinnerPlayerId: view.winnerPlayerId
    });

    const selfState = resolveGamblerAnimState({
      phase,
      playerId: state.playerId,
      currentPlayerId: view.currentPlayerId,
      lastAggressorPlayerId: view.lastAggressorPlayerId,
      toCall: myToCall(),
      chips: myChips(),
      pot: displayPot,
      ante: view.ante,
      roundWinnerPlayerId: roundResult?.winnerPlayerId,
      foldedPlayerId: roundResult?.foldedPlayerId,
      isTie: roundResult?.isTie,
      matchWinnerPlayerId: view.winnerPlayerId
    });

    renderer.setSceneState({
      phase,
      pot: displayPot,
      ante: view.ante ?? 5,
      startingChips: view.startingChips ?? 100,
      opponentPresent: Boolean(opponent),
      opponentChips: opponent ? (view.chips?.[opponent] ?? 0) : 0,
      opponentState,
      opponentIsTurn: Boolean(opponent) && !waiting && view.currentPlayerId === opponent,
      selfChips: myChips(),
      selfState,
      selfIsTurn: !waiting && isMyTurn()
    });
  }

  function renderOpponent(opponent: string | undefined, waiting: boolean): void {
    const view = state.publicView;
    dom.opponentSeat.classList.toggle("is-empty", !opponent);
    dom.opponentSeat.classList.toggle("is-turn", Boolean(opponent) && view.currentPlayerId === opponent);
    dom.opponentName.textContent = opponent ? "Opponent" : "Empty seat";
    dom.opponentChips.textContent = opponent ? `${view.chips?.[opponent] ?? 0} chips` : "";

    const opponentBet = opponent ? (view.bets?.[opponent] ?? 0) : 0;
    dom.opponentWager.textContent = opponentBet > 0 && !waiting ? `wagered ${opponentBet}` : "";

    // The opponent's card is readable the whole time: that is the game.
    const nextCard = waiting ? null : (state.privateView.opponentCard ?? null);
    const renderKey = waiting ? "waiting" : `r${view.round}:${nextCard ?? "down"}`;
    if (renderKey !== lastOpponentCardRenderKey) {
      lastOpponentCardRenderKey = renderKey;
      dom.opponentCard.innerHTML = waiting
        ? ""
        : renderCard(nextCard, "Opponent's forehead card", pendingCardMotion === "deal" ? "deal" : "none");
    }
  }

  function renderSelf(waiting: boolean): void {
    const view = state.publicView;
    const toCall = myToCall();
    dom.selfSeat.classList.toggle("is-turn", isMyTurn());
    dom.myChips.textContent = `${myChips()} chips`;

    const myBet = view.bets?.[state.playerId] ?? 0;
    const parts: string[] = [];
    if (myBet > 0 && !waiting) parts.push(`wagered ${myBet}`);
    if (toCall > 0) parts.push(`to call ${toCall}`);
    dom.myWager.textContent = parts.join(" · ");

    // Your own card stays face down until the round opens, so all you can do is
    // read the other forehead.
    const revealedCard = state.privateView.myCardRevealed ? state.privateView.myCard : null;
    const resolvedCard = typeof revealedCard === "string" && revealedCard !== "hidden" ? revealedCard : null;
    const renderKey = waiting ? "waiting" : `r${view.round}:${resolvedCard ?? "down"}`;
    if (renderKey !== lastMyCardRenderKey) {
      const motion: CardMotionKind =
        pendingCardMotion === "deal"
          ? "deal"
          : resolvedCard !== null && lastMyCardRenderKey.endsWith(":down")
            ? "flip"
            : "none";
      lastMyCardRenderKey = renderKey;
      dom.myCard.innerHTML = waiting ? "" : renderCard(resolvedCard, "Your forehead card", motion);
    }
  }

  function renderStatus(waiting: boolean): void {
    const view = state.publicView;
    if (waiting) {
      dom.status.textContent = "Waiting for an opponent to sit down.";
      return;
    }
    if (view.phase === "gameOver") {
      dom.status.textContent =
        view.winnerPlayerId === state.playerId ? "You cleaned out the table." : "You are out of chips.";
      return;
    }
    if (view.phase === "reveal") {
      dom.status.textContent = view.nextRoundRequests?.includes(state.playerId)
        ? "Waiting for your opponent to deal again."
        : "Round over. Play another round?";
      return;
    }
    if (!isMyTurn()) {
      dom.status.textContent = "Reading you. Waiting for your opponent to act.";
      return;
    }
    const toCall = myToCall();
    if (toCall <= 0) {
      dom.status.textContent = "Your turn. Check, or open with a bet.";
      return;
    }
    const capped = view.raiseCount >= view.maxRaises;
    dom.status.textContent = capped
      ? `Your turn. Raise cap reached, so call ${toCall} or die.`
      : `Your turn. ${toCall} to call, or read the other forehead and die.`;
  }

  function renderSizer(): void {
    const limit = maxWager();
    const sizing = can("bet") || can("raise");
    dom.sizer.classList.toggle("is-hidden", !sizing || limit <= 0);
    dom.quick.classList.toggle("is-hidden", !sizing || limit <= 0);
    if (!sizing || limit <= 0) {
      dom.quick.innerHTML = "";
      return;
    }

    wager = Math.max(1, Math.min(wager || defaultWager(limit), limit));
    dom.sizerCaption.textContent = can("raise") ? "Raise by" : "Bet";
    dom.slider.max = String(limit);
    dom.slider.value = String(wager);
    dom.wagerDown.disabled = wager <= 1;
    dom.wagerUp.disabled = wager >= limit;
    dom.wagerValue.textContent = String(wager);
    renderQuickWagers(limit);
    // Keep the primary button label in step with the slider.
    dom.bet.textContent = `Bet ${wager}`;
    dom.raise.textContent = `Raise ${wager}`;
  }

  function defaultWager(limit: number): number {
    const view = state.publicView;
    const suggested = Math.max(view.ante ?? 1, Math.round((view.pot ?? 0) / 2));
    return Math.max(1, Math.min(suggested, limit));
  }

  function renderQuickWagers(limit: number): void {
    const view = state.publicView;
    dom.quick.innerHTML = quickWagers(view.ante ?? 1, view.pot ?? 0, limit)
      .map(
        (preset) =>
          `<button type="button" class="ip-quick-button${preset.amount === wager ? " is-active" : ""}" data-wager="${preset.amount}">${preset.label}</button>`
      )
      .join("");
  }

  function renderActionRow(): void {
    const toCall = myToCall();
    toggleAction(dom.check, can("check"), "Check");
    toggleAction(dom.bet, can("bet"), `Bet ${wager}`);
    toggleAction(dom.call, can("call"), toCall > 0 ? `Call ${toCall}` : "Call");
    toggleAction(dom.double, can("double"), `Double ${toCall * 2}`);
    toggleAction(dom.raise, can("raise") && maxWager() > 0, `Raise ${wager}`);
    toggleAction(dom.die, can("die"), "Die");
    dom.actions.classList.toggle("is-hidden", myBettingActions().length === 0);
  }

  function toggleAction(button: HTMLButtonElement, enabled: boolean, label: string): void {
    button.classList.toggle("is-hidden", !enabled);
    button.disabled = !enabled;
    button.textContent = label;
  }

  function renderRevealPanel(opponent: string | undefined): void {
    const view = state.publicView;
    const result = view.roundResult;
    // The match-over modal takes over from the per-round panel.
    if (!result || view.phase !== "reveal") {
      dom.reveal.classList.add("is-hidden");
      return;
    }

    const myCard = result.cards[state.playerId] ?? null;
    const opponentCard = opponent ? (result.cards[opponent] ?? null) : null;
    dom.revealMyCard.innerHTML = renderCard(myCard, "Your card");
    dom.revealOpponentCard.innerHTML = renderCard(opponentCard, "Opponent's card");
    dom.revealVersus.textContent = "vs";

    const iWon = result.winnerPlayerId === state.playerId;
    dom.revealTitle.textContent = result.isTie
      ? "Split pot"
      : iWon
        ? `You take ${result.pot}`
        : `Opponent takes ${result.pot}`;
    dom.revealTitle.className = `ip-reveal-title ${result.isTie ? "is-tie" : iWon ? "is-win" : "is-loss"}`;

    dom.revealMyDelta.textContent = formatDelta(result.chipDelta[state.playerId] ?? 0);
    dom.revealOpponentDelta.textContent = opponent ? formatDelta(result.chipDelta[opponent] ?? 0) : "";

    const iRequested = view.nextRoundRequests?.includes(state.playerId) ?? false;
    const opponentRequested = (view.nextRoundRequests ?? []).some((playerId) => playerId !== state.playerId);
    dom.revealMessage.textContent = result.isTie
      ? "Equal ranks, so both wagers come back."
      : result.reason === "fold"
        ? iWon
          ? "Your opponent folded before the cards opened."
          : "You folded. Your chips stay in the pot."
        : iWon
          ? "The higher card wins the pot."
          : "The higher card takes it this time.";

    dom.nextRound.disabled = iRequested;
    dom.nextRound.textContent = iRequested
      ? "Waiting for opponent…"
      : opponentRequested
        ? "Next Round (opponent is ready)"
        : "Next Round";
    dom.reveal.classList.remove("is-hidden");
  }

  function formatDelta(delta: number): string {
    if (delta === 0) return "±0";
    return delta > 0 ? `+${delta}` : String(delta);
  }

  // ─── Toast & Transition Audio / FX ─────────────────────────────────────────

  function renderToast(): void {
    dom.toast.classList.toggle("is-hidden", !toast);
    dom.toast.textContent = toast ?? "";
  }

  function showToast(message: string): void {
    toast = message;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toast = null;
      renderToast();
    }, TOAST_MS);
    renderToast();
  }

  /**
   * The client only receives snapshots, so the last action is inferred from the
   * wager the previous turn holder added.
   */
  function describeTransition(before: IndianPokerPublicView, after: IndianPokerPublicView): string | null {
    const actor = before.currentPlayerId;
    if (!actor || before.phase !== "betting") return null;
    if (after.round !== before.round) return null;

    const who = actor === state.playerId ? "You" : "Opponent";
    const staked = (after.bets?.[actor] ?? 0) - (before.bets?.[actor] ?? 0);
    const owed = before.toCall?.[actor] ?? 0;

    if (after.phase === "reveal" || after.phase === "gameOver") {
      if (after.roundResult?.reason === "fold") return `${who} died`;
      return staked > 0 ? `${who} called ${staked}` : `${who} checked`;
    }
    if (staked <= 0) return `${who} checked`;
    if (owed > 0) return `${who} raised to ${after.bets?.[actor] ?? 0}`;
    return `${who} bet ${staked}`;
  }

  function triggerTransitionFx(before: IndianPokerPublicView, after: IndianPokerPublicView): void {
    // 1. New round dealt onto foreheads
    if (before.round !== after.round && after.round > 0) {
      pendingCardMotion = "deal";
      audio.playSfx("sfx_deal");
      const ante = after.ante ?? 5;
      renderer.spawnBetChips("self", ante);
      renderer.spawnBetChips("opponent", ante);
      return;
    }

    // 2. Betting actions & round resolution
    const actor = before.currentPlayerId;
    if (actor && before.phase === "betting" && after.round === before.round) {
      const actorSide = actor === state.playerId ? "self" : "opponent";
      const staked = Math.max(0, (after.bets?.[actor] ?? 0) - (before.bets?.[actor] ?? 0));
      const owed = Math.max(0, before.toCall?.[actor] ?? 0);
      const ante = Math.max(1, after.ante ?? 5);
      const isAllIn = staked > 0 && (after.chips?.[actor] ?? 0) === 0;
      const enteredResolution = after.phase === "reveal" || after.phase === "gameOver";
      const result = after.roundResult;

      if (enteredResolution && result?.reason === "fold") {
        audio.playSfx("sfx_fold");
      } else if (staked > 0) {
        if (isAllIn) {
          audio.playSfx("sfx_all_in", 0.02);
        } else if ((owed > 0 && staked > owed) || staked >= ante * 3) {
          audio.playSfx("sfx_chip_stack");
        } else {
          audio.playSfx("sfx_chip_single");
        }
        renderer.spawnBetChips(actorSide, staked, isAllIn);
      } else {
        audio.playSfx("sfx_check");
      }

      // Showdown or fold pot resolution + outcome fanfare
      if (enteredResolution) {
        const pot = result?.pot ?? Math.max(before.pot ?? 0, after.pot ?? 0);
        if (result?.reason === "showdown") {
          pendingCardMotion = "flip";
          scheduleDelayed(() => {
            audio.playSfx("sfx_reveal", 0.02);
          }, 120);
        }

        if (result) {
          const sweepTarget: "self" | "opponent" | "tie" = result.isTie
            ? "tie"
            : result.winnerPlayerId === state.playerId
              ? "self"
              : "opponent";
          scheduleDelayed(() => {
            renderer.spawnPotSweep(sweepTarget, pot);
            if (after.phase === "gameOver") {
              if (after.winnerPlayerId === state.playerId) {
                audio.playSfx("sfx_match_win", 0.01);
              } else {
                audio.playSfx("sfx_round_lose", 0.02);
              }
            } else if (!result.isTie) {
              if (result.winnerPlayerId === state.playerId) {
                audio.playSfx("sfx_pot_win", 0.02);
              } else {
                audio.playSfx("sfx_round_lose", 0.02);
              }
            }
          }, 260);
        }
      }
      return;
    }

    // 3. Fallback match-end fanfare if entering gameOver from another phase
    if (before.phase !== "gameOver" && after.phase === "gameOver") {
      if (after.winnerPlayerId === state.playerId) {
        audio.playSfx("sfx_match_win", 0.01);
      } else {
        audio.playSfx("sfx_round_lose", 0.02);
      }
    }
  }

  previousPublicView = state.publicView;
  render();

  return {
    update(input) {
      if (state.version === input.version) return;
      const before = previousPublicView;
      state.playerId = input.playerId;
      state.version = input.version;
      state.publicView = input.publicView;
      state.privateView = input.privateView;

      if (before) {
        if (before.round !== input.publicView.round || (before.phase === "gameOver" && input.publicView.phase !== "gameOver")) {
          clearSettlement();
        }
        triggerTransitionFx(before, state.publicView);
        if (before.round !== state.publicView.round && state.publicView.round > 0) {
          showToast(`Round ${state.publicView.round}: cards on foreheads`);
          wager = 0;
        } else {
          const message = describeTransition(before, state.publicView);
          if (message) showToast(message);
        }
      }
      previousPublicView = state.publicView;
      render();
    },
    isSettlementComplete() {
      const flippingCard = dom.myCard.querySelector(".is-flipping");
      const isFlipping = flippingCard?.getAnimations?.().some((animation) => animation.playState === "running" || animation.pending);
      return delayedTimers.size === 0 && !renderer.hasChipFlights() && !isFlipping;
    },
    destroy() {
      if (toastTimer) window.clearTimeout(toastTimer);
      clearSettlement();
      surface.removeEventListener("pointerdown", onFirstGesture);
      surface.removeEventListener("keydown", onFirstGesture);
      renderer.destroy();
      audio.destroy();
      surface.remove();
    }
  };
}
