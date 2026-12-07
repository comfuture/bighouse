import "./style.css";
import type { GameClientContext, GameClientSnapshot, MountedGameClient } from "@bighouse/game-sdk/client";
import { triggerPlacementFeedback, triggerSelectionFeedback } from "@bighouse/game-sdk/feedback";
import { createGameUi, type GameResultDialogState } from "@bighouse/ui";
import { getPieceSpriteFrame, type ChessPieceKey } from "./animation";
import { ChessAudioManager } from "./audio";
import { moveDestinationHints, type ChessSquare } from "./move-hints";
import { ChessFxRenderer, squareToGridPoint } from "./renderer";
export { gameMetadata } from "./client-metadata";

type ChessColor = "w" | "b";
type ChessPiece = "p" | "n" | "b" | "r" | "q" | "k";

type ChessPieceView = {
  square: ChessSquare;
  type: ChessPiece;
  color: ChessColor;
};

type ChessPublicView = {
  roomPhase?: "waiting" | "active" | "finished" | "closed";
  fen: string;
  board: Array<Array<ChessPieceView | null>>;
  currentPlayerId?: string;
  turn: ChessColor;
  clocks?: Record<"white" | "black", number>;
  activeClockStartedAt?: number;
  turnDeadline?: number;
  moveCount: number;
  history: string[];
  lastMove?: { from: ChessSquare; to: ChessSquare; san: string; playerId: string };
  winnerPlayerId?: string;
  result?: "checkmate" | "stalemate" | "draw" | "timeout";
  drawReason?: string;
  check: boolean;
};

type ChessPrivateView = {
  color?: "white" | "black";
};

type ChessClient = {
  playerId: string;
  version: number;
  serverTime: number;
  /** Display name of the other player, for the status line. */
  opponentName: string;
  publicView: ChessPublicView;
  privateView: ChessPrivateView;
  sendAction(action: { type: string; payload: Record<string, unknown> }): void;
  requestPlayAgain(): void;
  leaveFinishedGame(): void;
};

export function mountGame(container: HTMLElement, context: GameClientContext): MountedGameClient {
  const instance = createChessGame(container, toChessClient(context));
  const gameUi = createGameUi(container, context, context);
  gameUi.setResult(chessResultDialogState(context));
  return {
    update(nextContext) {
      instance.update(toChessClient({ ...context, ...nextContext }));
      gameUi.update(nextContext);
      gameUi.setResult(chessResultDialogState(nextContext), instance.resultPresentationComplete);
    },
    destroy() {
      gameUi.destroy();
      instance.destroy();
    }
  };
}

export function createChessGame(container: HTMLElement, client: ChessClient) {
  const state = { ...client, receivedAt: performance.now() };
  let selected: ChessSquare | undefined;
  let scrollFrame = 0;
  let pendingPromotion: { from: ChessSquare; to: ChessSquare } | undefined;
  let seenLastMoveKey = moveKey(client.publicView);
  let pendingMoveAnimationKey: string | undefined;
  let seenResultKey = resultKey(client.publicView);
  let checkWasActive = false;
  let checkOverlayTimer: ReturnType<typeof setTimeout> | undefined;
  let checkSfxTimer: ReturnType<typeof setTimeout> | undefined;
  let lastLowTimeSecond = -1;

  const audio = new ChessAudioManager();
  const surface = document.createElement("div");
  surface.className = "game-contained-surface chess-game";
  container.replaceChildren(surface);
  surface.innerHTML = `
    <div class="chess-header">
      <div class="chess-status" data-role="status"></div>
      <div class="chess-header-actions">
        <div class="chess-turn-notice is-hidden" data-role="turn-notice" aria-live="polite">
          <span class="chess-turn-dot" aria-hidden="true"></span>
          <span>Your move</span>
          <span class="chess-turn-color" data-role="turn-color"></span>
        </div>
        <button type="button" class="chess-mute-toggle" data-role="mute-toggle"></button>
      </div>
    </div>
    <div class="chess-clocks" aria-label="Chess clocks">
      <div class="chess-clock chess-clock-white" data-role="clock-white">
        <span class="chess-clock-label">White</span>
        <span class="chess-clock-time" data-role="clock-white-time">15:00</span>
      </div>
      <div class="chess-clock chess-clock-black" data-role="clock-black">
        <span class="chess-clock-label">Black</span>
        <span class="chess-clock-time" data-role="clock-black-time">15:00</span>
      </div>
    </div>
    <div class="chess-layout">
      <div class="chess-board-frame" data-role="board-frame">
        <div class="chess-check-overlay is-hidden" data-role="check-overlay" aria-live="assertive">Check</div>
        <div class="chess-board" data-role="board" aria-label="Chess board"></div>
        <div class="chess-move-ghost-layer" data-role="move-ghost-layer" aria-hidden="true"></div>
      </div>
      <aside class="chess-side">
        <div class="chess-side-title">Moves</div>
        <ol class="chess-history" data-role="history"></ol>
      </aside>
      <div class="chess-promotion-modal is-hidden" data-role="promotion-modal" role="dialog" aria-modal="true">
        <div class="chess-promotion-panel" data-role="promotion-panel"></div>
      </div>
    </div>
  `;

  const status = requireElement<HTMLElement>(surface, "[data-role='status']");
  const turnNotice = requireElement<HTMLElement>(surface, "[data-role='turn-notice']");
  const turnColor = requireElement<HTMLElement>(surface, "[data-role='turn-color']");
  const muteToggle = requireElement<HTMLButtonElement>(surface, "[data-role='mute-toggle']");
  const boardFrame = requireElement<HTMLElement>(surface, "[data-role='board-frame']");
  const checkOverlay = requireElement<HTMLElement>(surface, "[data-role='check-overlay']");
  const board = requireElement<HTMLElement>(surface, "[data-role='board']");
  const moveGhostLayer = requireElement<HTMLElement>(surface, "[data-role='move-ghost-layer']");
  const history = requireElement<HTMLOListElement>(surface, "[data-role='history']");
  const whiteClock = requireElement<HTMLElement>(surface, "[data-role='clock-white']");
  const blackClock = requireElement<HTMLElement>(surface, "[data-role='clock-black']");
  const whiteClockTime = requireElement<HTMLElement>(surface, "[data-role='clock-white-time']");
  const blackClockTime = requireElement<HTMLElement>(surface, "[data-role='clock-black-time']");
  const promotionModal = requireElement<HTMLElement>(surface, "[data-role='promotion-modal']");
  const promotionPanel = requireElement<HTMLElement>(surface, "[data-role='promotion-panel']");

  const fxRenderer = new ChessFxRenderer(boardFrame, board);

  const unlockAudioOnGesture = (): void => {
    void audio.unlock();
  };
  surface.addEventListener("pointerdown", unlockAudioOnGesture, { passive: true });
  surface.addEventListener("keydown", unlockAudioOnGesture, { passive: true });

  function syncMuteToggleButton(): void {
    muteToggle.textContent = audio.muted ? "🔇 음소거" : "🔊 사운드";
    muteToggle.classList.toggle("is-muted", audio.muted);
    muteToggle.ariaLabel = audio.muted ? "사운드 켜기" : "사운드 끄기";
  }

  muteToggle.addEventListener("click", () => {
    void audio.unlock();
    audio.toggleMute();
    syncMuteToggleButton();
  });
  syncMuteToggleButton();

  const clockTimer = setInterval(() => {
    renderClocks(serverNow(), true);
  }, 1_000);

  function render(): void {
    const { publicView, privateView, playerId } = state;
    const active = publicView.roomPhase === undefined || publicView.roomPhase === "active";
    const myTurn = active && publicView.currentPlayerId === playerId && !publicView.result;
    const blackPerspective = privateView.color === "black";
    const colorLabel = privateView.color ?? "spectator";
    const destinations = selected && myTurn ? moveDestinationHints(publicView.fen, selected) : undefined;
    const scrollSnapshot = captureScrollSnapshot(history);
    status.textContent = statusText(publicView, playerId, myTurn, colorLabel, state.opponentName);
    turnNotice.classList.toggle("is-hidden", !myTurn);
    turnColor.textContent = colorLabel;
    boardFrame.classList.toggle("is-my-turn", myTurn);
    board.classList.toggle("is-black-perspective", blackPerspective);
    renderClocks(serverNow(), false);
    updateCheckOverlay(publicView.check);
    clearMoveAnimationState();
    board.innerHTML = "";

    let checkedKingSquare: ChessSquare | null = null;
    const squares = orderedSquares(blackPerspective);

    for (let index = 0; index < squares.length; index += 1) {
      const square = squares[index]!;
      const colIdx = index % 8;
      const rowIdx = Math.floor(index / 8);
      const piece = pieceAt(publicView.board, square);
      const legalDestination = destinations?.legal.has(square) === true && selected !== square;
      const unsafeDestination = destinations?.unsafe.has(square) === true && selected !== square;
      const checkedKing = publicView.check && piece?.type === "k" && piece.color === publicView.turn;
      if (checkedKing) {
        checkedKingSquare = square;
      }
      const cell = document.createElement("button");
      const light = squareColor(square) === "light";
      cell.type = "button";
      cell.dataset.square = square;
      cell.className = [
        "chess-cell",
        light ? "is-light" : "is-dark",
        selected === square ? "is-selected" : "",
        legalDestination ? "is-legal-destination" : "",
        legalDestination && piece ? "is-capture-destination" : "",
        unsafeDestination ? "is-unsafe-destination" : "",
        checkedKing ? "is-in-check" : "",
        publicView.lastMove?.from === square || publicView.lastMove?.to === square ? "is-last" : ""
      ]
        .filter(Boolean)
        .join(" ");
      cell.dataset.gameElastic = "off";
      cell.disabled = !active || Boolean(publicView.result);
      cell.ariaLabel = `${piece ? `${pieceName(piece)} on ${square}` : `empty ${square}`}${legalDestination ? ", legal move" : ""}${unsafeDestination ? ", unsafe move would leave king in check" : ""}`;
      cell.addEventListener("mousedown", (event) => event.preventDefault());
      cell.addEventListener("click", (event) => {
        event.preventDefault();
        void audio.unlock();
        const keyboardActivated = event.detail === 0;
        handleSquareClick(square, piece);
        if (keyboardActivated) board.querySelector<HTMLButtonElement>(`[data-square="${square}"]`)?.focus();
      });

      if (colIdx === 0) {
        const rankBadge = document.createElement("span");
        rankBadge.className = "chess-coord chess-coord-rank";
        rankBadge.setAttribute("aria-hidden", "true");
        rankBadge.textContent = square[1]!;
        cell.append(rankBadge);
      }
      if (rowIdx === 7) {
        const fileBadge = document.createElement("span");
        fileBadge.className = "chess-coord chess-coord-file";
        fileBadge.setAttribute("aria-hidden", "true");
        fileBadge.textContent = square[0]!;
        cell.append(fileBadge);
      }

      if (piece) {
        cell.append(createPieceSpriteElement(piece, pieceName(piece)));
      }
      board.append(cell);
    }

    fxRenderer.setCheckSquare(checkedKingSquare, blackPerspective);

    history.innerHTML = "";
    for (let index = 0; index < publicView.history.length; index += 2) {
      const moveNumber = Math.floor(index / 2) + 1;
      const whiteMove = publicView.history[index];
      const blackMove = publicView.history[index + 1] ?? "";
      const item = document.createElement("li");
      item.textContent = `${moveNumber}. ${whiteMove} ${blackMove}`.trim();
      history.append(item);
    }

    triggerMoveFxAndAudio(publicView);
    renderPromotion();
    cancelAnimationFrame(scrollFrame);
    scrollFrame = restoreScrollSnapshot(history, scrollSnapshot);
  }

  function handleSquareClick(square: ChessSquare, piece: ChessPieceView | undefined): void {
    if (state.publicView.currentPlayerId !== state.playerId || state.publicView.result) return;
    const myColor = state.privateView.color === "black" ? "b" : "w";
    if (!selected) {
      if (piece?.color === myColor) {
        triggerSelectionFeedback();
        audio.playSfx("sfx_select", 0.05);
        selected = square;
        render();
      }
      return;
    }
    if (selected === square) {
      triggerSelectionFeedback();
      audio.playSfx("sfx_select", 0.05);
      selected = undefined;
      render();
      return;
    }
    if (piece?.color === myColor) {
      triggerSelectionFeedback();
      audio.playSfx("sfx_select", 0.05);
      selected = square;
      render();
      return;
    }
    if (!moveDestinationHints(state.publicView.fen, selected).legal.has(square)) {
      return;
    }
    const movingPiece = pieceAt(state.publicView.board, selected);
    if (movingPiece?.type === "p" && (square.endsWith("8") || square.endsWith("1"))) {
      triggerSelectionFeedback();
      audio.playSfx("sfx_select", 0.03);
      pendingPromotion = { from: selected, to: square };
      selected = undefined;
      render();
      return;
    }
    triggerPlacementFeedback();
    client.sendAction({ type: "move", payload: { from: selected, to: square } });
    selected = undefined;
    // Redraw now: if the move is rejected no new version arrives to clear the highlight.
    render();
  }

  // Clicking outside the piece choices backs out of the promotion.
  promotionModal.addEventListener("click", (event) => {
    if (event.target !== promotionModal || !pendingPromotion) return;
    pendingPromotion = undefined;
    render();
  });

  function renderPromotion(): void {
    if (!pendingPromotion) {
      promotionModal.classList.add("is-hidden");
      promotionPanel.innerHTML = "";
      return;
    }
    const color = state.privateView.color === "black" ? "b" : "w";
    promotionPanel.innerHTML = "";
    for (const piece of ["q", "r", "b", "n"] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chess-promotion-choice";
      button.ariaLabel = `Promote to ${pieceName({ color, type: piece, square: pendingPromotion.to })}`;
      const sprite = createPieceSpriteElement({ color, type: piece, square: pendingPromotion.to });
      button.append(sprite);
      button.addEventListener("click", () => {
        void audio.unlock();
        const move = pendingPromotion;
        pendingPromotion = undefined;
        if (move) {
          triggerPlacementFeedback();
          client.sendAction({ type: "move", payload: { from: move.from, to: move.to, promotion: piece } });
        }
        render();
      });
      promotionPanel.append(button);
    }
    promotionModal.classList.remove("is-hidden");
  }

  function updateCheckOverlay(check: boolean): void {
    if (check && !checkWasActive) {
      flashCheckOverlay();
    }
    checkWasActive = check;
  }

  function flashCheckOverlay(): void {
    if (checkOverlayTimer) {
      clearTimeout(checkOverlayTimer);
    }
    checkOverlay.classList.remove("is-hidden", "is-flashing");
    void checkOverlay.offsetWidth;
    checkOverlay.classList.add("is-flashing");
    checkOverlayTimer = setTimeout(() => {
      checkOverlay.classList.add("is-hidden");
      checkOverlay.classList.remove("is-flashing");
      checkOverlayTimer = undefined;
    }, 1_150);
  }

  function triggerMoveFxAndAudio(publicView: ChessPublicView): void {
    const move = publicView.lastMove;
    if (!move || !pendingMoveAnimationKey || moveKey(publicView) !== pendingMoveAnimationKey) return;
    const piece = pieceAt(publicView.board, move.to);
    if (!piece) return;

    const san = move.san ?? "";
    const isCapture = san.includes("x");
    const isCastle = san.startsWith("O-O");
    const isPromotion = san.includes("=");
    const isCheck = san.includes("+") || san.includes("#") || publicView.check;

    // Trigger tactile move SFX immediately
    if (isPromotion) {
      if (isCapture) audio.playSfx("sfx_capture", 0.04);
      audio.playSfx("sfx_promote", 0);
    } else if (isCastle) {
      audio.playSfx("sfx_castle", 0.03);
    } else if (isCapture) {
      audio.playSfx("sfx_capture", 0.05);
    } else {
      audio.playSfx("sfx_move", 0.05);
    }

    if (isCheck && !publicView.result) {
      if (checkSfxTimer) clearTimeout(checkSfxTimer);
      checkSfxTimer = setTimeout(() => {
        audio.playSfx("sfx_check", 0);
        checkSfxTimer = undefined;
      }, 95);
    }

    // Trigger DPR-scaled Canvas parabolic travel + VFX animation
    const blackPerspective = state.privateView.color === "black";
    const toCell = board.querySelector<HTMLElement>(`[data-square="${move.to}"]`);
    const targetSprite = toCell?.querySelector<HTMLElement>(".chess-piece-sprite");
    if (!targetSprite) return;

    const rookMove = isCastle ? castlingRookSquares(move.from, move.to, piece.color) : undefined;
    const rookTargetSprite = rookMove
      ? board.querySelector<HTMLElement>(`[data-square="${rookMove.to}"] .chess-piece-sprite`)
      : null;

    targetSprite.classList.add("is-move-target-hidden");
    rookTargetSprite?.classList.add("is-move-target-hidden");

    const pieceKey = `${piece.color}${piece.type}` as ChessPieceKey;
    const capturedColor: "w" | "b" = piece.color === "w" ? "b" : "w";

    fxRenderer.triggerMoveAnimation({
      pieceKey,
      from: squareToGridPoint(move.from, blackPerspective),
      to: squareToGridPoint(move.to, blackPerspective),
      isKnight: piece.type === "n",
      isCapture,
      capturedColor,
      isPromotion,
      rookTransfer: rookMove
        ? {
            pieceKey: `${piece.color}r` as ChessPieceKey,
            from: squareToGridPoint(rookMove.from, blackPerspective),
            to: squareToGridPoint(rookMove.to, blackPerspective)
          }
        : undefined,
      onComplete: () => {
        targetSprite.classList.remove("is-move-target-hidden");
        rookTargetSprite?.classList.remove("is-move-target-hidden");
      }
    });
  }

  function clearMoveAnimationState(): void {
    fxRenderer.cancelActiveTravels();
    board.querySelectorAll(".is-move-target-hidden").forEach((element) => {
      element.classList.remove("is-move-target-hidden");
    });
    moveGhostLayer.innerHTML = "";
  }

  function triggerResultFxAndAudio(publicView: ChessPublicView): void {
    const nextResultKey = resultKey(publicView);
    if (!nextResultKey) {
      seenResultKey = undefined;
      return;
    }
    if (nextResultKey === seenResultKey) return;
    seenResultKey = nextResultKey;

    if (publicView.winnerPlayerId) {
      const isSpectator = !state.privateView.color;
      if (isSpectator || publicView.winnerPlayerId === state.playerId) {
        audio.playSfx("sfx_win", 0);
        fxRenderer.triggerVictoryCelebration();
      } else {
        audio.playSfx("sfx_lose", 0);
      }
    } else {
      audio.playSfx("sfx_draw", 0);
    }
  }

  function renderClocks(now = serverNow(), emitLowTimeTick = false): void {
    const whiteRemaining = renderClock("white", whiteClock, whiteClockTime, now);
    const blackRemaining = renderClock("black", blackClock, blackClockTime, now);

    if (!emitLowTimeTick) return;
    const active = state.publicView.roomPhase === "active" && !state.publicView.result;
    if (!active) {
      lastLowTimeSecond = -1;
      return;
    }
    const activeRemaining = state.publicView.turn === "w" ? whiteRemaining : blackRemaining;
    const sec = Math.ceil(activeRemaining / 1_000);
    if (activeRemaining > 0 && activeRemaining <= 30_000 && sec !== lastLowTimeSecond) {
      lastLowTimeSecond = sec;
      audio.playSfx("sfx_low_time", 0.02);
    } else if (activeRemaining > 30_000) {
      lastLowTimeSecond = -1;
    }
  }

  function renderClock(color: "white" | "black", containerEl: HTMLElement, timeEl: HTMLElement, now: number): number {
    const remaining = clockRemainingMs(state.publicView, color, now);
    const active = state.publicView.roomPhase === "active" && !state.publicView.result && colorForTurn(state.publicView.turn) === color;
    containerEl.classList.toggle("is-active", active);
    containerEl.classList.toggle("is-low", remaining <= 60_000);
    timeEl.textContent = formatClock(remaining);
    containerEl.ariaLabel = `${color} ${formatClock(remaining)}${active ? " running" : ""}`;
    return remaining;
  }

  function serverNow(): number {
    return state.serverTime + Math.max(0, performance.now() - state.receivedAt);
  }

  render();

  return {
    resultPresentationComplete() {
      return !fxRenderer.hasPendingMoveOrVictoryEffects() &&
        !checkOverlay.getAnimations?.().some(animation => animation.playState === "running");
    },
    update(input: Omit<ChessClient, "sendAction" | "requestPlayAgain" | "leaveFinishedGame">) {
      const sameVersion = state.version === input.version;
      // Chat, presence and error updates repeat the last snapshot's server time.
      // Re-basing the clock on those would hand back the time already elapsed.
      if (input.serverTime !== state.serverTime) {
        state.serverTime = input.serverTime;
        state.receivedAt = performance.now();
      }
      state.opponentName = input.opponentName;
      if (sameVersion) {
        renderClocks(serverNow(), false);
        return;
      }
      state.playerId = input.playerId;
      state.version = input.version;
      state.publicView = input.publicView;
      state.privateView = input.privateView;
      const nextLastMoveKey = moveKey(input.publicView);
      // Rematch votes also advance the room version; rebuilding the board would cancel the last move.
      if (input.publicView.result && resultKey(input.publicView) === seenResultKey && nextLastMoveKey === seenLastMoveKey) {
        return;
      }
      pendingMoveAnimationKey = nextLastMoveKey && nextLastMoveKey !== seenLastMoveKey ? nextLastMoveKey : undefined;
      seenLastMoveKey = nextLastMoveKey;
      selected = undefined;
      pendingPromotion = undefined;
      render();
      pendingMoveAnimationKey = undefined;
      triggerResultFxAndAudio(input.publicView);
    },
    destroy() {
      clearInterval(clockTimer);
      cancelAnimationFrame(scrollFrame);
      if (checkOverlayTimer) {
        clearTimeout(checkOverlayTimer);
      }
      if (checkSfxTimer) {
        clearTimeout(checkSfxTimer);
      }
      surface.removeEventListener("pointerdown", unlockAudioOnGesture);
      surface.removeEventListener("keydown", unlockAudioOnGesture);
      clearMoveAnimationState();
      fxRenderer.destroy();
      audio.destroy();
      surface.remove();
    }
  };
}

function createPieceSpriteElement(piece: ChessPieceView, accessibleLabel?: string): HTMLSpanElement {
  const key = `${piece.color}${piece.type}` as ChessPieceKey;
  const frame = getPieceSpriteFrame(key);
  const el = document.createElement("span");
  el.className = `chess-piece-sprite chess-piece-${key}`;
  el.dataset.piece = key;
  el.style.setProperty("--sprite-col", String(frame.col));
  el.style.setProperty("--sprite-row", String(frame.row));
  if (accessibleLabel) {
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", accessibleLabel);
  } else {
    el.setAttribute("aria-hidden", "true");
  }
  return el;
}

function castlingRookSquares(
  kingFrom: ChessSquare,
  kingTo: ChessSquare,
  color: ChessColor
): { from: ChessSquare; to: ChessSquare } | undefined {
  if (color === "w" && kingFrom === "e1") {
    if (kingTo === "g1") return { from: "h1", to: "f1" };
    if (kingTo === "c1") return { from: "a1", to: "d1" };
  }
  if (color === "b" && kingFrom === "e8") {
    if (kingTo === "g8") return { from: "h8", to: "f8" };
    if (kingTo === "c8") return { from: "a8", to: "d8" };
  }
  return undefined;
}

function toChessClient(context: GameClientContext): ChessClient {
  return {
    playerId: context.playerId,
    version: context.version,
    serverTime: context.serverTime,
    opponentName: context.room.players.find((player) => player.playerId !== context.playerId)?.displayName || "opponent",
    publicView: {
      ...(context.publicView as ChessPublicView),
      roomPhase: context.phase
    },
    privateView: context.privateView as ChessPrivateView,
    sendAction: context.sendAction,
    requestPlayAgain: context.requestPlayAgain,
    leaveFinishedGame: context.leaveFinishedGame
  };
}

function chessResultDialogState(context: GameClientSnapshot): GameResultDialogState {
  const publicView = context.publicView as ChessPublicView;
  if (context.phase !== "finished" || !publicView.result) {
    return { open: false, title: "", message: "" };
  }
  const privateView = context.privateView as ChessPrivateView;
  const isSpectator = !privateView.color;
  const iRequested = context.rematchRequests.includes(context.playerId);
  let title: string;
  let message: string;
  if (publicView.winnerPlayerId) {
    title = isSpectator
      ? "Game Over"
      : publicView.winnerPlayerId === context.playerId
        ? resultTitleFor(publicView.result)
        : "Game Over";
    message = isSpectator
      ? resultMessageFor(publicView.result)
      : publicView.winnerPlayerId === context.playerId
        ? winningMessageFor(publicView.result)
        : losingMessageFor(publicView.result);
  } else {
    title = "Draw";
    message = publicView.drawReason
      ? `Draw by ${publicView.drawReason.replaceAll("_", " ")}.`
      : "The game ended in a draw.";
  }
  return {
    open: true,
    kicker: "Match complete",
    title,
    message: iRequested ? `${message} Waiting for your opponent to accept the rematch.` : message,
    primaryLabel: isSpectator ? "Spectating" : iRequested ? "Waiting..." : "Play again",
    secondaryLabel: "Leave",
    primaryDisabled: isSpectator || iRequested
  };
}

function requireElement<T extends Element>(container: HTMLElement, selector: string): T {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`Failed to mount chess game: ${selector}`);
  return element;
}

type ScrollSnapshot = {
  windowX: number;
  windowY: number;
  historyTop: number;
};

function captureScrollSnapshot(history: HTMLElement): ScrollSnapshot {
  return {
    windowX: window.scrollX,
    windowY: window.scrollY,
    historyTop: history.scrollTop
  };
}

/** Restores scroll now and once more after layout; returns the frame id so the caller can cancel it. */
function restoreScrollSnapshot(history: HTMLElement, snapshot: ScrollSnapshot): number {
  history.scrollTop = snapshot.historyTop;
  window.scrollTo(snapshot.windowX, snapshot.windowY);
  return requestAnimationFrame(() => {
    history.scrollTop = snapshot.historyTop;
    window.scrollTo(snapshot.windowX, snapshot.windowY);
  });
}

function orderedSquares(blackPerspective: boolean): ChessSquare[] {
  const files = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;
  const ranks = ["8", "7", "6", "5", "4", "3", "2", "1"] as const;
  const orderedFiles = blackPerspective ? [...files].reverse() : files;
  const orderedRanks = blackPerspective ? [...ranks].reverse() : ranks;
  return orderedRanks.flatMap((rank) => orderedFiles.map((file) => `${file}${rank}` as ChessSquare));
}

function pieceAt(board: ChessPublicView["board"], square: ChessSquare): ChessPieceView | undefined {
  for (const row of board) {
    const piece = row.find((candidate) => candidate?.square === square);
    if (piece) return piece;
  }
  return undefined;
}

function squareColor(square: ChessSquare): "light" | "dark" {
  const file = square.charCodeAt(0) - "a".charCodeAt(0);
  const rank = Number(square[1]) - 1;
  return (file + rank) % 2 === 0 ? "dark" : "light";
}

function moveKey(publicView: ChessPublicView): string | undefined {
  const move = publicView.lastMove;
  return move ? `${publicView.moveCount}:${move.playerId}:${move.from}:${move.to}:${move.san}` : undefined;
}

function resultKey(publicView: ChessPublicView): string | undefined {
  if (!publicView.result) return undefined;
  return `${publicView.result}:${publicView.winnerPlayerId ?? "draw"}:${publicView.drawReason ?? ""}`;
}

function pieceName(piece: ChessPieceView): string {
  const color = piece.color === "w" ? "white" : "black";
  const names: Record<ChessPiece, string> = {
    p: "pawn",
    n: "knight",
    b: "bishop",
    r: "rook",
    q: "queen",
    k: "king"
  };
  return `${color} ${names[piece.type]}`;
}

function statusText(publicView: ChessPublicView, playerId: string, myTurn: boolean, colorLabel: string, opponentName: string): string {
  if (publicView.result) {
    if (publicView.winnerPlayerId) {
      if (colorLabel === "spectator") {
        return "Game Over";
      }
      return publicView.winnerPlayerId === playerId ? "You Win!" : "You Lose!";
    }
    return "Draw";
  }
  if (myTurn) return `Your turn (${colorLabel})`;
  if (publicView.check) return `Check - waiting for ${opponentName}`;
  return publicView.roomPhase === "active" || publicView.roomPhase === undefined
    ? `Waiting for ${opponentName}`
    : "Waiting for opponent";
}

function clockRemainingMs(publicView: ChessPublicView, color: "white" | "black", serverNow: number): number {
  const clocks = publicView.clocks ?? { white: 15 * 60 * 1000, black: 15 * 60 * 1000 };
  const base = Number.isFinite(clocks[color]) ? clocks[color] : 15 * 60 * 1000;
  if (
    publicView.roomPhase === "active" &&
    !publicView.result &&
    colorForTurn(publicView.turn) === color &&
    publicView.activeClockStartedAt !== undefined
  ) {
    return Math.max(0, base - Math.max(0, serverNow - publicView.activeClockStartedAt));
  }
  return Math.max(0, base);
}

function colorForTurn(turn: ChessColor): "white" | "black" {
  return turn === "w" ? "white" : "black";
}

function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function resultTitleFor(result: ChessPublicView["result"]): string {
  return result === "timeout" ? "Time Forfeit" : "Checkmate";
}

function resultMessageFor(result: ChessPublicView["result"]): string {
  return result === "timeout" ? "The game ended on time." : "The game ended in checkmate.";
}

function winningMessageFor(result: ChessPublicView["result"]): string {
  return result === "timeout" ? "You won on time." : "You won by checkmate.";
}

function losingMessageFor(result: ChessPublicView["result"]): string {
  return result === "timeout" ? "You lost on time." : "You lost by checkmate.";
}
