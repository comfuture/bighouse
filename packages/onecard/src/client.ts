import "./style.css";
import type { GameClientContext, MountedGameClient } from "@bighouse/game-sdk/client";
import { triggerCardSubmitFeedback, triggerSelectionFeedback } from "@bighouse/game-sdk/feedback";
import { createGameUi, type MountedGameUi } from "@bighouse/ui";
import cardsArtSheetUrl from "./assets/images/cards_art_sheet.png?url";
import tableFeltUrl from "./assets/images/table_felt.png?url";
import {
  evaluateCardFlightPose,
  getSpriteCell,
  isAttackCard,
  resolveCardCenterSprite,
  resolveCardSpecialBadge,
  resolveSuitSprite,
  type OneCardSpriteKey
} from "./animation";
import { OneCardAudioManager } from "./audio";
import {
  clampFlightCenter,
  clampFlightPosition,
  fitFlightCardSize,
  type FlightCardBounds
} from "./flight";
import { OneCardFxRenderer } from "./renderer";
import { cardPlayProblem, isJoker, rankOf, type Suit } from "./rules";
export { gameMetadata } from "./client-metadata";

export type OneCardPublicView = {
  roomPhase?: "waiting" | "active" | "finished" | "closed";
  discardPile: string[];
  deckCount: number;
  currentPlayerId?: string;
  turnDirection: "clockwise" | "counterclockwise";
  activeAttackCount: number;
  activeAttackCard?: string;
  chosenSuit?: Suit;
  winnerPlayerId?: string;
  eliminatedPlayerIds: string[];
  hasExtraTurn: boolean;
  rematchRequests?: string[];
  hands: Record<string, { count: number }>;
};

export type OneCardPrivateView = {
  hand: string[];
};

export type OneCardClient = {
  playerId: string;
  version: number;
  /** Display names by player id. */
  names: Record<string, string>;
  publicView: OneCardPublicView;
  privateView: OneCardPrivateView;
  sendAction(action: { type: string; payload: Record<string, unknown> }): void;
  requestPlayAgain(): void;
  leaveFinishedGame(): void;
};

export type OneCardGameInstance = {
  update(input: Omit<OneCardClient, "sendAction" | "requestPlayAgain" | "leaveFinishedGame">): void;
  attachGameUi(ui: MountedGameUi): void;
  destroy(): void;
};

const SUIT_SYMBOLS = {
  S: "♠",
  H: "♥",
  C: "♣",
  D: "♦",
  J: "🃏"
};

const SUIT_NAMES = {
  S: "Spade",
  H: "Heart",
  C: "Club",
  D: "Diamond"
};

type ActionNoticeTone = "play" | "draw" | "attack" | "turn";

type ActionNotice = {
  text: string;
  tone: ActionNoticeTone;
};

type LocalDrawReveal = {
  startIndex: number;
  count: number;
  version: number;
  revealed: boolean;
};

const maxBundleFlyers = 5;
const singleFlightMs = 460;
const bundleFlightMs = 620;
const bundleStaggerMs = 70;
const drawRevealHoldMs = 1_200;

function spriteSpanHtml(key: OneCardSpriteKey, extraClass = ""): string {
  const cell = getSpriteCell(key);
  const cls = extraClass ? `onecard-sprite ${extraClass}` : "onecard-sprite";
  return `<span class="${cls}" style="background-position: ${cell.bgPosXPercent}% ${cell.bgPosYPercent}%;" aria-hidden="true"></span>`;
}

export function mountGame(container: HTMLElement, context: GameClientContext): MountedGameClient {
  const instance = createOneCardGame(container, toOneCardClient(context));
  const gameUi = createGameUi(container, context, context);
  instance.attachGameUi(gameUi);
  return {
    update(nextContext) {
      gameUi.update(nextContext);
      instance.update(toOneCardClient({ ...context, ...nextContext }));
    },
    destroy() {
      gameUi.destroy();
      instance.destroy();
    }
  };
}

function toOneCardClient(context: GameClientContext): OneCardClient {
  return {
    playerId: context.playerId,
    version: context.version,
    names: Object.fromEntries(context.room.players.map((player) => [player.playerId, player.displayName || "Player"])),
    publicView: {
      ...(context.publicView as OneCardPublicView),
      roomPhase: context.phase,
      rematchRequests: context.rematchRequests
    },
    privateView: context.privateView as OneCardPrivateView,
    sendAction: context.sendAction,
    requestPlayAgain: context.requestPlayAgain,
    leaveFinishedGame: context.leaveFinishedGame
  };
}

export function createOneCardGame(container: HTMLElement, client: OneCardClient): OneCardGameInstance {
  const state = { ...client };
  const audio = new OneCardAudioManager();
  const artSheetCssVal = `url("${cardsArtSheetUrl}")`;
  const tableFeltCssVal = `url("${tableFeltUrl}")`;

  const surface = document.createElement("div");
  surface.className = "game-contained-surface onecard-game";
  surface.style.setProperty("--onecard-felt-url", tableFeltCssVal);
  surface.style.setProperty("--onecard-art-sheet-url", artSheetCssVal);
  container.replaceChildren(surface);
  surface.innerHTML = `
    <div class="onecard-table" data-role="table">
      <!-- Opponent Seats -->
      <div class="opponent-seats">
        <div class="seat-top" data-role="seat-top"></div>
        <div class="seat-left" data-role="seat-left"></div>
        <div class="seat-right" data-role="seat-right"></div>
      </div>

      <!-- Center Stage -->
      <div class="onecard-center-stage" data-role="center-stage">
        <!-- Deck / Draw Pile -->
        <div class="onecard-deck" data-role="deck" aria-label="Draw deck">
          <div class="deck-cards">
            <div class="deck-card-back">${spriteSpanHtml("cardBack", "deck-crest-sprite")}</div>
            <div class="deck-card-back">${spriteSpanHtml("cardBack", "deck-crest-sprite")}</div>
            <div class="deck-card-back">${spriteSpanHtml("cardBack", "deck-crest-sprite")}</div>
          </div>
          <div class="deck-info">
            <span class="deck-count" data-role="deck-count">0</span>
            <span class="deck-label">DRAW</span>
          </div>
        </div>

        <!-- Direction Indicators -->
        <div class="direction-indicator" data-role="direction-indicator">
          <div class="direction-arrow arrow-cw">↻</div>
        </div>

        <!-- Discard Pile / Open Card -->
        <div class="onecard-discard" data-role="discard" aria-label="Discard pile">
          <div class="discard-pile-shadows"></div>
          <div class="discard-card-holder" data-role="discard-card-holder"></div>
        </div>

        <!-- Joker / 7 Declared Suit Banner -->
        <div class="wild-suit-banner is-hidden" data-role="wild-suit-banner"></div>
        <div class="table-action-toast is-hidden" data-role="action-toast" aria-live="polite"></div>
      </div>

      <!-- Game Status Bar -->
      <div class="onecard-status-bar" data-role="status-bar"></div>
      <div class="turn-tracker" data-role="turn-tracker" aria-live="polite"></div>

      <!-- Bottom / Current Player Hand Area -->
      <div class="player-hand-container" data-role="player-hand-container">
        <div class="hand-header">
          <div class="hand-header-left">
            <span class="player-name" data-role="player-name">Your Hand</span>
            <button type="button" class="onecard-mute-btn" data-role="mute-toggle" aria-pressed="${audio.muted ? "true" : "false"}">${audio.muted ? "🔇 음소거" : "🔊 사운드"}</button>
          </div>
          <div class="hand-actions">
            <button type="button" class="draw-button is-hidden" data-role="draw-button">Draw</button>
            <button type="button" class="pass-button is-hidden" data-role="pass-button">Pass / End Turn</button>
          </div>
        </div>
        <div class="player-hand" data-role="player-hand"></div>
      </div>

      <!-- Joker / 7 Suit Picker Modal -->
      <div class="suit-picker-modal is-hidden" data-role="suit-picker">
        <div class="suit-picker-panel">
          <h3>Choose a Suit</h3>
          <div class="suit-buttons">
            <button type="button" class="suit-btn is-spade" data-suit="S">${spriteSpanHtml("suitSpade", "suit-btn-sprite")}<span>♠ Spade</span></button>
            <button type="button" class="suit-btn is-heart" data-suit="H">${spriteSpanHtml("suitHeart", "suit-btn-sprite")}<span>♥ Heart</span></button>
            <button type="button" class="suit-btn is-club" data-suit="C">${spriteSpanHtml("suitClub", "suit-btn-sprite")}<span>♣ Club</span></button>
            <button type="button" class="suit-btn is-diamond" data-suit="D">${spriteSpanHtml("suitDiamond", "suit-btn-sprite")}<span>♦ Diamond</span></button>
          </div>
        </div>
      </div>

    </div>
  `;

  // Query DOM selectors
  const tableEl = surface.querySelector<HTMLElement>("[data-role='table']");
  const centerStageEl = surface.querySelector<HTMLElement>("[data-role='center-stage']");
  const seatTop = surface.querySelector<HTMLElement>("[data-role='seat-top']");
  const seatLeft = surface.querySelector<HTMLElement>("[data-role='seat-left']");
  const seatRight = surface.querySelector<HTMLElement>("[data-role='seat-right']");
  const deckEl = surface.querySelector<HTMLElement>("[data-role='deck']");
  const deckCountEl = surface.querySelector<HTMLElement>("[data-role='deck-count']");
  const directionEl = surface.querySelector<HTMLElement>("[data-role='direction-indicator']");
  const discardHolder = surface.querySelector<HTMLElement>("[data-role='discard-card-holder']");
  const discardEl = surface.querySelector<HTMLElement>("[data-role='discard']");
  const wildSuitBanner = surface.querySelector<HTMLElement>("[data-role='wild-suit-banner']");
  const actionToast = surface.querySelector<HTMLElement>("[data-role='action-toast']");
  const statusBar = surface.querySelector<HTMLElement>("[data-role='status-bar']");
  const turnTracker = surface.querySelector<HTMLElement>("[data-role='turn-tracker']");
  const playerHandContainer = surface.querySelector<HTMLElement>("[data-role='player-hand-container']");
  const playerName = surface.querySelector<HTMLElement>("[data-role='player-name']");
  const playerHandEl = surface.querySelector<HTMLElement>("[data-role='player-hand']");
  const drawButton = surface.querySelector<HTMLButtonElement>("[data-role='draw-button']");
  const passButton = surface.querySelector<HTMLButtonElement>("[data-role='pass-button']");
  const muteButton = surface.querySelector<HTMLButtonElement>("[data-role='mute-toggle']");
  const suitPicker = surface.querySelector<HTMLElement>("[data-role='suit-picker']");
  let gameUi: MountedGameUi | undefined;

  const fxRenderer = tableEl ? new OneCardFxRenderer(tableEl, centerStageEl, discardEl) : null;

  // State variables for pending suit choice & feedback
  let pendingJokerCard: string | null = null;
  let pendingJokerSourceEl: HTMLElement | null = null;
  let drawNotice: { playerId: string; count: number; wasAttack: boolean; version: number } | null = null;
  let drawNoticeTimer: number | undefined;
  let actionNotice: ActionNotice | null = null;
  let actionNoticeTimer: number | undefined;
  let localDrawReveal: LocalDrawReveal | null = null;
  let localDrawRevealTimer: number | undefined;
  let localDrawRevealClearTimer: number | undefined;
  let directionFlashTimer: number | undefined;
  let flightTimers: number[] = [];
  let flightAnimationFrames: number[] = [];
  let flightElements: HTMLElement[] = [];

  const handleViewportChange = (): void => {
    clearFlightAnimations();
    clearLocalDrawReveal(true);
  };

  const handleAudioUnlockGesture = (): void => {
    void audio.unlock();
  };

  surface.addEventListener("pointerdown", handleAudioUnlockGesture, { passive: true });
  surface.addEventListener("keydown", handleAudioUnlockGesture, { passive: true });
  window.addEventListener("resize", handleViewportChange);
  window.visualViewport?.addEventListener("resize", handleViewportChange);

  function syncMuteButton(): void {
    if (!muteButton) return;
    muteButton.textContent = audio.muted ? "🔇 음소거" : "🔊 사운드";
    muteButton.setAttribute("aria-pressed", audio.muted ? "true" : "false");
    muteButton.classList.toggle("is-muted", audio.muted);
  }

  muteButton?.addEventListener("click", () => {
    const nextMuted = audio.toggleMute();
    if (!nextMuted) {
      void audio.unlock();
    }
    syncMuteButton();
  });

  // Set event listeners
  deckEl?.addEventListener("click", () => {
    drawCard();
  });

  drawButton?.addEventListener("click", () => {
    drawCard();
  });

  passButton?.addEventListener("click", () => {
    void audio.unlock();
    triggerSelectionFeedback();
    audio.playSfx("sfx_card_play", 0.04);
    client.sendAction({ type: "pass", payload: {} });
  });

  suitPicker?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-suit]");
    if (btn && pendingJokerCard) {
      const chosenSuit = btn.getAttribute("data-suit") as Suit | null;
      void audio.unlock();
      triggerCardSubmitFeedback();
      audio.playSfx("sfx_card_play", 0.05);
      if (chosenSuit) {
        audio.playSfx("sfx_suit_pick", 0.03);
        fxRenderer?.triggerSuitWave(chosenSuit);
      }
      if (pendingJokerSourceEl && discardEl) {
        triggerFlyAnimation(pendingJokerSourceEl, discardEl, pendingJokerCard, {
          label: `You played ${formatCardName(pendingJokerCard)}`,
          tone: isAttackCard(pendingJokerCard) ? "attack" : "play"
        });
      }
      setActionNotice(`You played ${formatCardName(pendingJokerCard)}`, "play");
      client.sendAction({
        type: "playCard",
        payload: { card: pendingJokerCard, chosenSuit }
      });
      suitPicker.classList.add("is-hidden");
      pendingJokerCard = null;
      pendingJokerSourceEl = null;
    }
  });

  function renderCard(cardStr: string): HTMLElement {
    const cardEl = document.createElement("div");
    const isBJ = cardStr === "BJ";
    const isCJ = cardStr === "CJ";
    const badge = resolveCardSpecialBadge(cardStr);
    const centerSprite = resolveCardCenterSprite(cardStr);
    cardEl.dataset.card = cardStr;

    const badgeHtml = badge
      ? `<div class="card-effect-badge is-${badge.kind}">${spriteSpanHtml(badge.sprite, "badge-sprite")}<span>${badge.label}</span></div>`
      : "";

    if (isBJ || isCJ) {
      cardEl.className = `onecard-card is-joker ${isCJ ? "is-color-joker" : "is-black-joker"}`;
      cardEl.innerHTML = `
        <div class="card-inner">
          <div class="card-corner top-left">
            <span class="card-rank">★</span>
            <span class="card-symbol">JKR</span>
          </div>
          <div class="card-center card-art-medallion is-joker-art">
            ${spriteSpanHtml(centerSprite, "card-center-sprite")}
          </div>
          <div class="joker-text">${isCJ ? "COLOR JOKER" : "B&W JOKER"}</div>
          ${badgeHtml}
        </div>
      `;
    } else {
      const suit = cardStr.slice(-1) as Suit;
      const rank = cardStr.slice(0, -1);
      const symbol = SUIT_SYMBOLS[suit] ?? "";
      const isRed = suit === "H" || suit === "D";
      const isCourt = rank === "A" || rank === "J" || rank === "Q" || rank === "K";
      const isWildSeven = rank === "7";
      const suitClass = `is-suit-${suit.toLowerCase()}`;

      cardEl.className = [
        "onecard-card",
        isRed ? "is-red" : "",
        suitClass,
        isCourt ? "is-court" : "",
        isWildSeven ? "is-wild-seven" : "",
        isAttackCard(cardStr) ? "is-attack-card" : ""
      ]
        .filter(Boolean)
        .join(" ");

      cardEl.innerHTML = `
        <div class="card-inner">
          <div class="card-corner top-left">
            <span class="card-rank">${rank}</span>
            <span class="card-symbol">${symbol}</span>
          </div>
          <div class="card-center card-art-medallion ${isCourt || isWildSeven ? "is-illustrated-court" : "is-suit-gem"}">
            ${spriteSpanHtml(centerSprite, "card-center-sprite")}
          </div>
          ${badgeHtml}
          <div class="card-corner bottom-right">
            <span class="card-rank">${rank}</span>
            <span class="card-symbol">${symbol}</span>
          </div>
        </div>
      `;
    }
    return cardEl;
  }

  function renderCardBack(): HTMLElement {
    const cardEl = document.createElement("div");
    cardEl.className = "onecard-card is-card-back";
    cardEl.innerHTML = `
      <div class="card-back-pattern">
        ${spriteSpanHtml("cardBack", "card-back-crest-sprite")}
      </div>
    `;
    return cardEl;
  }

  function getPlayableCards(hand: string[], pub: OneCardPublicView): string[] {
    return hand.filter((card) => cardPlayProblem(pub, card) === null);
  }

  function triggerFlyAnimation(
    fromEl: HTMLElement,
    targetEl: HTMLElement,
    cardStr?: string,
    options: { count?: number; label?: string; tone?: ActionNoticeTone } = {}
  ): number {
    const startRect = fromEl.getBoundingClientRect();
    const endRect = targetEl.getBoundingClientRect();
    const count = Math.max(1, options.count ?? 1);
    const flyerCount = Math.min(count, maxBundleFlyers);
    const reduced = fxRenderer?.isReducedMotion() ?? false;
    const duration = reduced ? 240 : count > 1 ? bundleFlightMs : singleFlightMs;
    const viewport = getFlightViewport();
    const { width: cardWidth, height: cardHeight } = fitFlightCardSize(
      getRenderedFlightCardBounds(fromEl, targetEl),
      viewport.width
    );
    const startCenterX = clampFlightCenter(startRect.left + startRect.width / 2, cardWidth / 2, viewport.left, viewport.width);
    const startCenterY = clampFlightCenter(startRect.top + startRect.height / 2, cardHeight / 2, viewport.top, viewport.height);
    const endCenterX = clampFlightCenter(endRect.left + endRect.width / 2, cardWidth / 2, viewport.left, viewport.width);
    const endCenterY = clampFlightCenter(endRect.top + endRect.height / 2, cardHeight / 2, viewport.top, viewport.height);
    const trailTone = options.tone ?? (cardStr ? "play" : "draw");

    for (let index = 0; index < flyerCount; index += 1) {
      const offset = (index - (flyerCount - 1) / 2) * 8;
      const landingOffset = count > 1 ? (index - (flyerCount - 1) / 2) * 5 : 0;
      const flyerStartX = clampFlightCenter(startCenterX + offset, cardWidth / 2, viewport.left, viewport.width);
      const flyerStartY = clampFlightCenter(startCenterY - Math.abs(offset) * 0.4, cardHeight / 2, viewport.top, viewport.height);
      const flyerEndX = clampFlightCenter(endCenterX + landingOffset, cardWidth / 2, viewport.left, viewport.width);
      const flyerEndY = clampFlightCenter(endCenterY - Math.abs(landingOffset) * 0.35, cardHeight / 2, viewport.top, viewport.height);
      const initialTiltDeg = offset * 0.9;
      const finalTiltDeg = landingOffset * -1.4 + (index % 2 === 0 ? 2.5 : -2.5);
      const arcHeight = reduced ? 8 : count > 1 ? 56 + index * 6 : undefined;

      const flyer = cardStr ? renderCard(cardStr) : renderCardBack();
      flyer.style.setProperty("--onecard-art-sheet-url", artSheetCssVal);
      flyer.classList.add("flyer-animating", trailTone === "play" || trailTone === "attack" ? "is-play-flight" : "is-draw-flight");
      if (count > 1) {
        flyer.classList.add("is-bundle-flight");
      }
      flyer.style.position = "fixed";
      flyer.style.left = `${clampFlightPosition(flyerStartX - cardWidth / 2, cardWidth, viewport.left, viewport.width)}px`;
      flyer.style.top = `${clampFlightPosition(flyerStartY - cardHeight / 2, cardHeight, viewport.top, viewport.height)}px`;
      flyer.style.width = `${cardWidth}px`;
      flyer.style.height = `${cardHeight}px`;
      flyer.style.margin = "0";
      flyer.style.zIndex = "999";
      flyer.style.opacity = "0.9";
      flyer.style.transform = `rotate(${initialTiltDeg}deg) scale(${count > 1 ? 0.92 : 1})`;
      appendFlightElement(flyer);

      const delay = index * bundleStaggerMs;
      setFlightTimeout(() => {
        fxRenderer?.emitFlightTrail({
          startClientX: flyerStartX,
          startClientY: flyerStartY,
          endClientX: flyerEndX,
          endClientY: flyerEndY,
          durationMs: duration,
          tone: trailTone,
          arcHeight
        });

        const startTs = typeof performance !== "undefined" ? performance.now() : Date.now();
        const baseScale = cardStr ? 0.98 : 0.88;

        const stepFlyer = (nowTs: number): void => {
          const progress = Math.min(1, Math.max(0, (nowTs - startTs) / duration));
          const pose = evaluateCardFlightPose({
            startX: flyerStartX,
            startY: flyerStartY,
            endX: flyerEndX,
            endY: flyerEndY,
            progress,
            arcHeight,
            initialTiltDeg,
            finalTiltDeg,
            scaleLift: reduced ? 0.04 : cardStr ? 0.16 : 0.1
          });

          const leftPx = clampFlightPosition(pose.x - cardWidth / 2, cardWidth, viewport.left, viewport.width);
          const topPx = clampFlightPosition(pose.y - cardHeight / 2, cardHeight, viewport.top, viewport.height);
          flyer.style.left = `${leftPx}px`;
          flyer.style.top = `${topPx}px`;
          flyer.style.transform = `rotate(${pose.rotationDeg.toFixed(2)}deg) scale(${(pose.scale * baseScale).toFixed(3)})`;
          flyer.style.opacity = String(pose.opacity);

          if (progress < 1) {
            requestFlightAnimationFrame(stepFlyer);
          } else {
            flyer.style.transition = "opacity 120ms ease";
            flyer.style.opacity = "0";
            setFlightTimeout(() => removeFlightElement(flyer), 120);
          }
        };

        requestFlightAnimationFrame(stepFlyer);
      }, delay);
    }

    if (count > 1) {
      const badge = document.createElement("div");
      badge.className = "card-flight-badge";
      badge.textContent = `+${count}`;
      badge.style.left = `${clampFlightCenter(startCenterX, 24, viewport.left, viewport.width)}px`;
      badge.style.top = `${clampFlightCenter(startCenterY, 18, viewport.top, viewport.height)}px`;
      appendFlightElement(badge);
      requestFlightAnimationFrame(() => {
        badge.style.left = `${clampFlightCenter(endCenterX, 24, viewport.left, viewport.width)}px`;
        badge.style.top = `${clampFlightCenter(endCenterY - cardHeight * 0.45, 18, viewport.top, viewport.height)}px`;
      });
      setFlightTimeout(() => {
        badge.classList.add("is-fading");
        setFlightTimeout(() => removeFlightElement(badge), 180);
      }, duration + (flyerCount - 1) * bundleStaggerMs);
    }

    if (options.label) {
      const label = document.createElement("div");
      label.className = `card-flight-label is-${options.tone ?? "draw"}`;
      label.textContent = options.label;
      label.style.left = `${clampFlightCenter(startCenterX, 110, viewport.left, viewport.width)}px`;
      label.style.top = `${clampFlightCenter(startCenterY - cardHeight * 0.7, 20, viewport.top, viewport.height)}px`;
      appendFlightElement(label);
      requestFlightAnimationFrame(() => {
        label.style.left = `${clampFlightCenter(endCenterX, 110, viewport.left, viewport.width)}px`;
        label.style.top = `${clampFlightCenter(endCenterY - cardHeight * 0.75, 20, viewport.top, viewport.height)}px`;
      });
      setFlightTimeout(() => {
        label.classList.add("is-fading");
        setFlightTimeout(() => removeFlightElement(label), 160);
      }, duration + 160);
    }

    return duration + (flyerCount - 1) * bundleStaggerMs;
  }

  function getRenderedFlightCardBounds(fromEl: HTMLElement, targetEl: HTMLElement): FlightCardBounds | undefined {
    const cardSelector = ".onecard-card, .onecard-deck, .onecard-discard, .deck-card-back";
    const measuredElement = [fromEl, targetEl]
      .flatMap((element) =>
        element.matches(cardSelector)
          ? [element]
          : [...element.querySelectorAll<HTMLElement>(cardSelector)]
      )
      .find((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
    if (!measuredElement) return undefined;
    const rect = measuredElement.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }

  function getFlightViewport(): { left: number; top: number; width: number; height: number } {
    const visualViewport = window.visualViewport;
    if (visualViewport && visualViewport.width > 0 && visualViewport.height > 0) {
      return {
        left: visualViewport.offsetLeft,
        top: visualViewport.offsetTop,
        width: visualViewport.width,
        height: visualViewport.height
      };
    }
    return {
      left: 0,
      top: 0,
      width: window.innerWidth || document.documentElement.clientWidth || 320,
      height: window.innerHeight || document.documentElement.clientHeight || 480
    };
  }

  function setDrawNotice(playerId: string, count: number, wasAttack: boolean, version: number): void {
    if (drawNoticeTimer) window.clearTimeout(drawNoticeTimer);
    drawNotice = { playerId, count, wasAttack, version };
    drawNoticeTimer = window.setTimeout(() => {
      if (drawNotice?.version === version) {
        drawNotice = null;
        render();
      }
    }, 2400);
  }

  function setActionNotice(text: string, tone: ActionNoticeTone): void {
    if (actionNoticeTimer) window.clearTimeout(actionNoticeTimer);
    actionNotice = { text, tone };
    actionNoticeTimer = window.setTimeout(() => {
      actionNotice = null;
      render();
    }, 1_800);
    renderActionToast();
  }

  function scheduleLocalDrawReveal(startIndex: number, count: number, version: number, delayMs: number): void {
    if (localDrawRevealTimer) window.clearTimeout(localDrawRevealTimer);
    if (localDrawRevealClearTimer) window.clearTimeout(localDrawRevealClearTimer);
    localDrawReveal = { startIndex, count, version, revealed: false };
    localDrawRevealTimer = window.setTimeout(() => {
      if (localDrawReveal?.version !== version) return;
      localDrawReveal.revealed = true;
      render();
      localDrawRevealClearTimer = window.setTimeout(() => {
        if (localDrawReveal?.version === version) {
          localDrawReveal = null;
          render();
        }
      }, drawRevealHoldMs);
    }, Math.max(180, delayMs - 80));
  }

  function clearLocalDrawReveal(renderAfterClear: boolean): void {
    if (localDrawRevealTimer) window.clearTimeout(localDrawRevealTimer);
    if (localDrawRevealClearTimer) window.clearTimeout(localDrawRevealClearTimer);
    localDrawRevealTimer = undefined;
    localDrawRevealClearTimer = undefined;
    const hadLocalDrawReveal = localDrawReveal !== null;
    localDrawReveal = null;
    if (renderAfterClear && hadLocalDrawReveal) render();
  }

  function setFlightTimeout(callback: () => void, delayMs: number): void {
    const timer = window.setTimeout(() => {
      flightTimers = flightTimers.filter((candidate) => candidate !== timer);
      callback();
    }, delayMs);
    flightTimers.push(timer);
  }

  function requestFlightAnimationFrame(callback: (timestamp: number) => void): void {
    const frame = window.requestAnimationFrame((ts) => {
      flightAnimationFrames = flightAnimationFrames.filter((candidate) => candidate !== frame);
      callback(ts);
    });
    flightAnimationFrames.push(frame);
  }

  function appendFlightElement(element: HTMLElement): void {
    flightElements.push(element);
    document.body.appendChild(element);
  }

  function removeFlightElement(element: HTMLElement): void {
    element.remove();
    flightElements = flightElements.filter((candidate) => candidate !== element);
  }

  function clearFlightAnimations(): void {
    for (const timer of flightTimers) {
      window.clearTimeout(timer);
    }
    flightTimers = [];
    for (const frame of flightAnimationFrames) {
      window.cancelAnimationFrame(frame);
    }
    flightAnimationFrames = [];
    for (const element of flightElements) {
      element.remove();
    }
    flightElements = [];
  }

  function findDrawFromSnapshot(oldPub: OneCardPublicView, newPub: OneCardPublicView): { playerId: string; count: number; wasAttack: boolean } | null {
    const actorId = oldPub.currentPlayerId;
    if (!actorId) return null;
    const oldCount = oldPub.hands[actorId]?.count;
    const newCount = newPub.hands[actorId]?.count;
    if (oldCount === undefined || newCount === undefined || newCount <= oldCount) return null;
    if (newPub.discardPile.length > oldPub.discardPile.length) return null;
    return { playerId: actorId, count: newCount - oldCount, wasAttack: oldPub.activeAttackCount > 0 };
  }

  function drawCard(): void {
    void audio.unlock();
    const isMyTurn = state.publicView.currentPlayerId === state.playerId;
    if (isMyTurn && !state.publicView.winnerPlayerId) {
      triggerSelectionFeedback();
      client.sendAction({ type: "drawCard", payload: {} });
    }
  }

  function render(): void {
    const pub = state.publicView;
    const priv = state.privateView;
    const isMyTurn = pub.currentPlayerId === state.playerId && !pub.winnerPlayerId;
    const nextPlayerId = getNextPlayerId(pub);
    const playable = getPlayableCards(priv.hand, pub);
    const hasPlayableCard = playable.length > 0;

    fxRenderer?.setState({
      turnDirection: pub.turnDirection,
      activeAttackCount: pub.activeAttackCount,
      chosenSuit: pub.chosenSuit,
      hasWinner: Boolean(pub.winnerPlayerId)
    });

    // Render deck count
    if (deckCountEl) {
      deckCountEl.textContent = String(pub.deckCount);
    }
    if (deckEl) {
      deckEl.classList.toggle("is-glow", isMyTurn);
    }

    // Render direction indicator
    if (directionEl) {
      directionEl.className = `direction-indicator ${pub.turnDirection === "clockwise" ? "is-clockwise" : "is-counterclockwise"}`;
      directionEl.ariaLabel = `${pub.turnDirection} turn direction`;
      directionEl.innerHTML = pub.turnDirection === "clockwise"
        ? `<div class="direction-arrow arrow-cw">↻</div>`
        : `<div class="direction-arrow arrow-ccw">↺</div>`;
    }

    // Render open card discard pile
    if (discardEl) {
      discardEl.classList.toggle("is-under-attack", pub.activeAttackCount > 0);
    }
    if (discardHolder) {
      discardHolder.innerHTML = "";
      const topCard = pub.discardPile[pub.discardPile.length - 1];
      if (topCard) {
        discardHolder.appendChild(renderCard(topCard));
      }
    }

    // Render Wild Suit banner if Joker/7 suit declared
    if (wildSuitBanner) {
      if (pub.chosenSuit) {
        wildSuitBanner.classList.remove("is-hidden");
        const symbol = SUIT_SYMBOLS[pub.chosenSuit] ?? "";
        const name = SUIT_NAMES[pub.chosenSuit] ?? "";
        const isRed = pub.chosenSuit === "H" || pub.chosenSuit === "D";
        const suitSprite = spriteSpanHtml(resolveSuitSprite(pub.chosenSuit), "wild-suit-sprite");
        wildSuitBanner.className = `wild-suit-banner ${isRed ? "is-red" : ""}`;
        wildSuitBanner.innerHTML = `${suitSprite}<span>Wild Suit: <span class="wild-suit-symbol">${symbol}</span> ${name}</span>`;
      } else {
        wildSuitBanner.classList.add("is-hidden");
      }
    }

    // Render dynamic seat positions
    renderSeats();
    renderTurnTracker(pub, nextPlayerId);
    renderActionToast();
    syncMuteButton();

    if (playerHandContainer) {
      playerHandContainer.classList.toggle("is-active-turn", isMyTurn);
      playerHandContainer.classList.toggle("is-next-turn", nextPlayerId === state.playerId && !isMyTurn && !pub.winnerPlayerId);
    }
    if (playerName) {
      playerName.textContent = isMyTurn ? "Your Hand - Turn" : nextPlayerId === state.playerId ? "Your Hand - Next" : "Your Hand";
    }

    // Render Draw & Pass buttons
    if (drawButton) {
      if (isMyTurn) {
        drawButton.classList.remove("is-hidden");
        drawButton.classList.toggle("is-urgent", pub.activeAttackCount > 0 && !hasPlayableCard);
        drawButton.textContent = pub.activeAttackCount > 0 ? `Draw +${pub.activeAttackCount}` : "Draw";
      } else {
        drawButton.classList.add("is-hidden");
        drawButton.classList.remove("is-urgent");
      }
    }
    if (passButton) {
      if (isMyTurn && pub.hasExtraTurn) {
        passButton.classList.remove("is-hidden");
      } else {
        passButton.classList.add("is-hidden");
      }
    }

    // Render status bar message
    if (statusBar) {
      statusBar.innerHTML = "";
      if (pub.winnerPlayerId) {
        statusBar.className = "onecard-status-bar";
        statusBar.textContent = pub.winnerPlayerId === state.playerId ? "🏆 You Won!" : "Game Over";
      } else if (pub.activeAttackCount > 0) {
        statusBar.className = "onecard-status-bar active-attack";
        statusBar.innerHTML = hasPlayableCard
          ? `Attack <strong>+${pub.activeAttackCount}</strong>: defend or draw`
          : `Attack <strong>+${pub.activeAttackCount}</strong>: no defense card, draw from the deck`;
      } else if (drawNotice) {
        statusBar.className = "onecard-status-bar draw-notice";
        const subject = drawNotice.playerId === state.playerId ? "You" : getPlayerName(drawNotice.playerId);
        const cardText = drawNotice.count === 1 ? "1 card" : `${drawNotice.count} cards`;
        statusBar.textContent = drawNotice.wasAttack
          ? `${subject} picked up ${cardText} from the deck.`
          : `${subject} drew ${cardText} from the deck.`;
      } else {
        statusBar.className = "onecard-status-bar";
        if (isMyTurn) {
          statusBar.textContent = pub.hasExtraTurn ? "Extra turn: play or pass" : "Your turn: play or draw";
        } else {
          const activeName = getPlayerName(pub.currentPlayerId);
          statusBar.textContent = `Waiting for ${activeName}...`;
        }
      }
    }

    // Render player's hand cards with gentle parlor fan polish
    if (playerHandEl) {
      playerHandEl.innerHTML = "";
      playerHandEl.style.setProperty("--hand-card-overlap", `${getMobileHandOverlap(priv.hand.length)}px`);
      const handLen = priv.hand.length;
      const mid = (handLen - 1) / 2;
      const denom = Math.max(1, mid);

      priv.hand.forEach((card, index) => {
        const cardEl = renderCard(card);
        const fanNorm = handLen > 1 ? (index - mid) / denom : 0;
        const fanAngle = fanNorm * Math.min(4.2, handLen * 0.65);
        const fanDrop = Math.abs(fanNorm) * Math.abs(fanNorm) * Math.min(8, handLen * 0.9);
        cardEl.style.setProperty("--fan-angle", `${fanAngle.toFixed(2)}deg`);
        cardEl.style.setProperty("--fan-drop", `${fanDrop.toFixed(1)}px`);

        const isPlayable = isMyTurn && playable.includes(card);
        const reveal = localDrawReveal;
        const isDrawReveal =
          reveal !== null &&
          index >= reveal.startIndex &&
          index < reveal.startIndex + reveal.count;

        if (isDrawReveal && reveal) {
          cardEl.classList.add(reveal.revealed ? "is-newly-drawn" : "is-draw-pending");
          cardEl.style.setProperty("--draw-reveal-index", String(index - reveal.startIndex));
        }

        if (isPlayable) {
          cardEl.classList.add("is-playable");
          cardEl.addEventListener("click", () => {
            void audio.unlock();
            const rank = rankOf(card);
            if (isJoker(card) || rank === "7") {
              triggerSelectionFeedback();
              pendingJokerCard = card;
              pendingJokerSourceEl = cardEl;
              suitPicker?.classList.remove("is-hidden");
            } else {
              triggerCardSubmitFeedback();
              audio.playSfx("sfx_card_play", 0.05);
              if (discardEl) {
                triggerFlyAnimation(cardEl, discardEl, card, {
                  label: `You played ${formatCardName(card)}`,
                  tone: isAttackCard(card) ? "attack" : "play"
                });
              }
              setActionNotice(`You played ${formatCardName(card)}`, "play");
              client.sendAction({ type: "playCard", payload: { card } });
            }
          });
        } else if (isMyTurn) {
          cardEl.classList.add("is-unplayable");
        }
        playerHandEl.appendChild(cardEl);
      });
    }

    renderResultModal();
  }

  function getPlayerName(playerId?: string): string {
    if (!playerId) return "Opponent";
    if (playerId === state.playerId) return "You";
    return state.names[playerId] ?? "Player";
  }

  /** Player names are user input: escape them before they go into markup. */
  function playerNameHtml(playerId?: string): string {
    return getPlayerName(playerId).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  }

  function formatCardName(card: string): string {
    return card;
  }

  function getMobileHandOverlap(cardCount: number): number {
    if (cardCount >= 15) return -44;
    if (cardCount >= 12) return -40;
    if (cardCount >= 9) return -34;
    if (cardCount >= 8) return -28;
    return -24;
  }

  function getRelativeSeat(playerId: string): "bottom" | "left" | "top" | "right" {
    const playersList = Object.keys(state.publicView.hands);
    const myIndex = playersList.indexOf(state.playerId);
    const targetIndex = playersList.indexOf(playerId);
    if (myIndex < 0 || targetIndex < 0) return "top";

    const N = playersList.length;
    const rel = (targetIndex - myIndex + N) % N;

    if (rel === 0) return "bottom";
    if (N === 2) return "top"; // 2 players: opponent is top
    if (N === 3) {
      return rel === 1 ? "left" : "top"; // 3 players: left, top
    }
    // 4 players
    if (rel === 1) return "left";
    if (rel === 2) return "top";
    return "right";
  }

  function getPlayerTargetElement(playerId: string): HTMLElement | null {
    if (playerId === state.playerId) return playerHandEl;
    const relativeSeat = getRelativeSeat(playerId);
    if (relativeSeat === "top") return seatTop;
    if (relativeSeat === "left") return seatLeft;
    if (relativeSeat === "right") return seatRight;
    return null;
  }

  function getNextPlayerId(pub: OneCardPublicView): string | undefined {
    const players = Object.keys(pub.hands).filter((playerId) => !pub.eliminatedPlayerIds.includes(playerId));
    if (!pub.currentPlayerId || players.length <= 1) return undefined;
    const currentIndex = players.indexOf(pub.currentPlayerId);
    if (currentIndex < 0) return undefined;
    const offset = pub.turnDirection === "clockwise" ? 1 : -1;
    return players[(currentIndex + offset + players.length) % players.length];
  }

  function renderTurnTracker(pub: OneCardPublicView, nextPlayerId?: string): void {
    if (!turnTracker) return;
    const directionLabel = pub.turnDirection === "clockwise" ? "Clockwise" : "Counterclockwise";
    const directionArrow = pub.turnDirection === "clockwise" ? "↻" : "↺";
    turnTracker.className = `turn-tracker ${pub.turnDirection === "clockwise" ? "is-clockwise" : "is-counterclockwise"}`;
    turnTracker.innerHTML = `
      <span class="turn-pill is-direction">${directionArrow} ${directionLabel}</span>
      <span class="turn-pill is-current">Turn: ${playerNameHtml(pub.currentPlayerId)}</span>
      ${nextPlayerId ? `<span class="turn-pill is-next">Next: ${playerNameHtml(nextPlayerId)}</span>` : ""}
    `;
  }

  function renderActionToast(): void {
    if (!actionToast) return;
    if (!actionNotice) {
      actionToast.className = "table-action-toast is-hidden";
      actionToast.textContent = "";
      return;
    }
    actionToast.className = `table-action-toast is-${actionNotice.tone}`;
    actionToast.textContent = actionNotice.text;
  }

  function flashDirectionIndicator(): void {
    if (!directionEl) return;
    if (directionFlashTimer) window.clearTimeout(directionFlashTimer);
    directionEl.classList.remove("is-direction-flash");
    void directionEl.offsetWidth;
    directionEl.classList.add("is-direction-flash");
    directionFlashTimer = window.setTimeout(() => {
      directionEl.classList.remove("is-direction-flash");
      directionFlashTimer = undefined;
    }, 900);
  }

  function renderSeats() {
    const pub = state.publicView;
    const playersList = Object.keys(pub.hands);
    const nextPlayerId = getNextPlayerId(pub);

    // Reset all seats
    if (seatTop) seatTop.innerHTML = "";
    if (seatLeft) seatLeft.innerHTML = "";
    if (seatRight) seatRight.innerHTML = "";

    playersList.forEach((pid) => {
      if (pid === state.playerId) return; // Skip us

      const rel = getRelativeSeat(pid);
      const seatEl = rel === "top" ? seatTop : rel === "left" ? seatLeft : rel === "right" ? seatRight : null;
      if (!seatEl) return;

      const handInfo = pub.hands[pid];
      const count = handInfo?.count ?? 0;
      const isTurn = pub.currentPlayerId === pid && !pub.winnerPlayerId;
      const isNext = nextPlayerId === pid && !pub.winnerPlayerId;
      const isBankrupt = pub.eliminatedPlayerIds.includes(pid);

      seatEl.innerHTML = `
        <div class="opponent-profile ${isTurn ? "is-active-turn" : ""} ${isNext ? "is-next-turn" : ""} ${isBankrupt ? "is-bankrupt" : ""}">
          <div class="opponent-avatar">👤</div>
          <div class="opponent-name">${playerNameHtml(pid)}</div>
          <div class="opponent-hand-preview">
            <div class="card-back-icon">${spriteSpanHtml("cardBack", "mini-back-sprite")}</div>
            <span class="opponent-card-count">x${count}</span>
          </div>
          ${isBankrupt ? `<div class="bankrupt-badge">BANKRUPT</div>` : ""}
          ${count === 1 && !isBankrupt ? `<div class="onecard-badge">ONE CARD!</div>` : ""}
        </div>
      `;
    });
  }

  function renderResultModal(): void {
    const pub = state.publicView;
    if (!pub.winnerPlayerId || pub.roomPhase !== "finished") {
      gameUi?.setResult({ open: false, title: "", message: "" });
      return;
    }

    const requested = pub.rematchRequests ?? [];
    const iRequested = requested.includes(state.playerId);
    const oppRequested = requested.some((id) => id !== state.playerId);

    const winnerName = getPlayerName(pub.winnerPlayerId);
    gameUi?.setResult({
      open: true,
      title: pub.winnerPlayerId === state.playerId ? "Victory" : "Defeat",
      message: `${winnerName} won the match. ${
        iRequested
          ? "Waiting for opponent..."
          : oppRequested
            ? "Opponent wants to play again."
            : "Choose whether to play another round."
      }`,
      primaryLabel: iRequested ? "Waiting..." : "Play again",
      primaryDisabled: iRequested,
      secondaryLabel: "Leave"
    }, () => flightElements.length === 0 && localDrawReveal === null);
  }

  render();

  return {
    attachGameUi(ui) {
      gameUi = ui;
      renderResultModal();
    },
    update(input) {
      if (state.version === input.version) return;
      const oldPub = state.publicView;
      const newPub = input.publicView;
      if (oldPub.winnerPlayerId && !newPub.winnerPlayerId) {
        clearFlightAnimations();
        clearLocalDrawReveal(false);
      }
      const directionChanged =
        oldPub?.turnDirection !== undefined &&
        newPub?.turnDirection !== undefined &&
        oldPub.turnDirection !== newPub.turnDirection;

      // Track card play transition for SFX + VFX + opponent card flight
      if (!oldPub.winnerPlayerId && newPub.discardPile.length > oldPub.discardPile.length) {
        const topPlayed = newPub.discardPile[newPub.discardPile.length - 1]!;
        const actorId = oldPub.currentPlayerId;
        const playedRank = rankOf(topPlayed);
        const isLocalActor = actorId === input.playerId;

        if (actorId) {
          setActionNotice(`${getPlayerName(actorId)} played ${formatCardName(topPlayed)}`, "play");
        }
        if (actorId && !isLocalActor) {
          audio.playSfx("sfx_card_play", 0.05);
          const sourceSeatEl = getPlayerTargetElement(actorId);
          if (sourceSeatEl && discardEl) {
            triggerFlyAnimation(sourceSeatEl, discardEl, topPlayed, {
              label: `${getPlayerName(actorId)} played ${formatCardName(topPlayed)}`,
              tone: isAttackCard(topPlayed) ? "attack" : "play"
            });
          }
        }

        // Special card SFX & canvas VFX
        if (isJoker(topPlayed)) {
          audio.playSfx("sfx_joker", 0.03);
          fxRenderer?.triggerJokerBurst(topPlayed === "CJ");
        } else if (newPub.activeAttackCount > oldPub.activeAttackCount) {
          audio.playSfx("sfx_attack", 0.04);
          fxRenderer?.triggerAttackHit();
        } else if (playedRank === "J") {
          audio.playSfx("sfx_jump", 0.04);
          fxRenderer?.triggerJumpBurst();
        } else if (playedRank === "Q" || directionChanged) {
          audio.playSfx("sfx_reverse", 0.03);
          fxRenderer?.triggerReverseBurst();
        }

        // Suit change ripple for opponent 7/Joker suit declarations
        if (newPub.chosenSuit && newPub.chosenSuit !== oldPub.chosenSuit && !isLocalActor) {
          audio.playSfx("sfx_suit_pick", 0.03);
          fxRenderer?.triggerSuitWave(newPub.chosenSuit);
        }
      } else if (directionChanged) {
        audio.playSfx("sfx_reverse", 0.03);
        fxRenderer?.triggerReverseBurst();
      }

      // Track card draw transition
      const draw = oldPub.winnerPlayerId ? null : findDrawFromSnapshot(oldPub, newPub);
      if (draw && deckEl) {
        audio.playSfx(draw.count > 1 || draw.wasAttack ? "sfx_card_bundle" : "sfx_card_draw", 0.05);
        const targetEl = getPlayerTargetElement(draw.playerId);
        const subject = getPlayerName(draw.playerId);
        const cardText = draw.count === 1 ? "1 card" : `${draw.count} cards`;
        let animationMs = 0;
        if (targetEl) {
          animationMs = triggerFlyAnimation(deckEl, targetEl, undefined, {
            count: draw.count,
            label: draw.wasAttack ? `${subject} takes +${draw.count}` : `${subject} drew ${cardText}`,
            tone: draw.wasAttack ? "attack" : "draw"
          });
        }
        if (draw.playerId === input.playerId) {
          const oldHandLength = state.privateView?.hand?.length ?? 0;
          const newCardCount = Math.max(0, (input.privateView?.hand?.length ?? 0) - oldHandLength);
          if (newCardCount > 0) {
            scheduleLocalDrawReveal(oldHandLength, newCardCount, input.version, animationMs || singleFlightMs);
          }
        }
        setDrawNotice(draw.playerId, draw.count, draw.wasAttack, input.version);
        setActionNotice(
          draw.wasAttack ? `${subject} picked up ${cardText}` : `${subject} drew ${cardText}`,
          draw.wasAttack ? "attack" : "draw"
        );
      }

      // One Card alert when any player drops to exactly 1 card
      if (oldPub && newPub && !newPub.winnerPlayerId) {
        const hitOneCard = Object.keys(newPub.hands).some((pid) => {
          const prevCount = oldPub.hands[pid]?.count ?? 0;
          const nextCount = newPub.hands[pid]?.count ?? 0;
          return prevCount > 1 && nextCount === 1;
        });
        if (hitOneCard) {
          audio.playSfx("sfx_onecard_alert", 0.02);
          fxRenderer?.triggerOneCardAlert();
        }
      }

      // Win / Lose transition
      if (oldPub && newPub && !oldPub.winnerPlayerId && newPub.winnerPlayerId) {
        if (newPub.winnerPlayerId === input.playerId) {
          audio.playSfx("sfx_win", 0);
          fxRenderer?.triggerWinCelebration();
        } else {
          audio.playSfx("sfx_lose", 0);
        }
      }

      if (directionChanged) {
        setActionNotice(`Direction reversed: ${newPub.turnDirection}`, "turn");
      }

      state.playerId = input.playerId;
      state.version = input.version;
      state.names = input.names;
      state.publicView = input.publicView;
      state.privateView = input.privateView;
      render();
      if (directionChanged) {
        flashDirectionIndicator();
      }
    },
    destroy() {
      if (drawNoticeTimer) window.clearTimeout(drawNoticeTimer);
      if (actionNoticeTimer) window.clearTimeout(actionNoticeTimer);
      clearLocalDrawReveal(false);
      if (directionFlashTimer) window.clearTimeout(directionFlashTimer);
      surface.removeEventListener("pointerdown", handleAudioUnlockGesture);
      surface.removeEventListener("keydown", handleAudioUnlockGesture);
      window.removeEventListener("resize", handleViewportChange);
      window.visualViewport?.removeEventListener("resize", handleViewportChange);
      clearFlightAnimations();
      fxRenderer?.destroy();
      audio.destroy();
      surface.remove();
    }
  };
}
