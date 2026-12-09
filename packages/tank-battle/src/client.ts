import "./style.css";
import Phaser from "phaser";
import type { GameClientContext, MountedGameClient } from "@bighouse/game-sdk/client";
import { triggerPlacementFeedback, triggerSelectionFeedback } from "@bighouse/game-sdk/feedback";
import { createGameUi, type MountedGameUi } from "@bighouse/ui";
import skyBackdropUrl from "./assets/images/sky_backdrop.png?url";
import parallaxMountainsUrl from "./assets/images/parallax_mountains.png?url";
import cloudsSheetUrl from "./assets/images/clouds_sheet.png?url";
import terrainTileUrl from "./assets/images/terrain_tile.png?url";
import tanksSheetUrl from "./assets/images/tanks_sheet.png?url";
import barrelProjectileSheetUrl from "./assets/images/barrel_projectile_sheet.png?url";
import explosionSheetUrl from "./assets/images/explosion_sheet.png?url";
import itemsSheetUrl from "./assets/images/items_sheet.png?url";
import supplyPlaneUrl from "./assets/images/supply_plane.png?url";
import supplyCrateParachuteUrl from "./assets/images/supply_crate_parachute.png?url";
import supplyCrateUrl from "./assets/images/supply_crate.png?url";
import grenadeSpriteUrl from "./assets/images/grenade_sprite.png?url";
import scatterMissileSpriteUrl from "./assets/images/scatter_missile_sprite.png?url";
import scatterSubmissileUrl from "./assets/images/scatter_submissile.png?url";
import {
  BARREL_FRAME_INDEX,
  BARREL_PROJECTILE_SHEET_SPEC,
  CLOUDS_SHEET_SPEC,
  EXPLOSION_SHEET_SPEC,
  IMPACT_EFFECT_MS,
  ITEM_ICON_FRAME,
  ITEMS_SHEET_SPEC,
  PROJECTILE_FRAME_BY_ITEM,
  TANK_SHEET_SPEC,
  createInitialClouds,
  createInitialWindStreaks,
  evaluateAirdropPlane,
  evaluateParachuteDrop,
  evaluateTankPose,
  grenadeCountdownSeconds,
  resolveTankAnimState,
  selectExplosionFrame,
  shotPlaybackFrame,
  stepCloudDrift,
  stepWindStreaks,
  type DriftingCloud,
  type WindStreak
} from "./animation";
import { createTankBattleAudio, type TankBattleAudioController } from "./audio";
import { clamp, resolveTerrainColumns, simulateTrajectory, tankFacing } from "./physics";
import {
  GRENADE_FUSE_DEFAULT,
  GRENADE_FUSE_MAX,
  GRENADE_FUSE_MIN,
  TURN_MS,
  type AirdropRecord,
  type BattlePoint,
  type LastShot,
  type SupplyCrate,
  type TankBattlePrivateView,
  type TankBattlePublicView,
  type TankItem,
  type TankItemSelection,
  type TerrainColumn
} from "./types";
export { gameMetadata } from "./client-metadata";

type TankBattleClient = {
  playerId: string;
  version: number;
  serverTime: number;
  /** `performance.now()` when the snapshot carrying `serverTime` arrived. */
  receivedAt: number;
  connected: boolean;
  /** Bumped by the host whenever the server rejects one of this player's actions. */
  actionErrorRevision: number;
  publicView: TankBattlePublicView;
  privateView: TankBattlePrivateView;
  sendAction(action: { type: string; payload: Record<string, unknown> }): void;
  requestPlayAgain(): void;
  leaveFinishedGame(): void;
};

type BattleButton = {
  container: Phaser.GameObjects.Container;
  background: Phaser.GameObjects.Rectangle;
  label: Phaser.GameObjects.Text;
  icon?: Phaser.GameObjects.Sprite | Phaser.GameObjects.Image;
};

type TankVisual = {
  aura: Phaser.GameObjects.Arc;
  barrel: Phaser.GameObjects.Sprite;
  hull: Phaser.GameObjects.Sprite;
  displayX: number;
  displayY: number;
};

type CrateVisual = {
  container: Phaser.GameObjects.Container;
  sprite: Phaser.GameObjects.Image;
  tag: Phaser.GameObjects.Text;
  glow: Phaser.GameObjects.Arc;
};

type ActiveExplosion = {
  sprite: Phaser.GameObjects.Sprite;
  startedAt: number;
  durationMs: number;
};

type ParachuteAnim = {
  crate: SupplyCrate;
  sprite: Phaser.GameObjects.Image;
  startedAt?: number;
  releaseProgress: number;
  durationMs: number;
  startX: number;
  startY: number;
  landed: boolean;
};

type AirdropAnimation = {
  record: AirdropRecord;
  startedAt: number;
  planeDurationMs: number;
  planeSprite: Phaser.GameObjects.Image;
  parachutes: ParachuteAnim[];
  lastTrailAt: number;
};

type ShotAnimation = {
  shot: LastShot;
  startedAt: number;
  baseView: TankBattlePublicView;
  impactStartedAt?: number;
  lastTrailAt: number;
  nextBounceIdx: number;
  lastTickSecond: number;
  splitTriggered: boolean;
  crateExplosionsTriggered: boolean;
  subSprites: Phaser.GameObjects.Image[];
  subImpacted: boolean[];
  grenadeRotation: number;
};

type QueuedShotAnimation = Pick<ShotAnimation, "shot" | "baseView">;

type TankBattleLocalState = {
  selectedItem: TankItemSelection;
  angle: number;
  power: number;
  grenadeFuse: number;
  lastOwnShotPower?: number;
};

type TankBattleLayout = {
  mode: "standard" | "compact-landscape";
  width: number;
  height: number;
  battleWidth: number;
  battleHeight: number;
  aimWidth: number;
  aimHeight: number;
  hudCenterX: number;
  playerRightX: number;
  move: {
    leftX: number;
    rightX: number;
    y: number;
    buttonWidth: number;
    buttonHeight: number;
  };
  angle: {
    minusX: number;
    plusX: number;
    y: number;
    buttonWidth: number;
    buttonHeight: number;
    textX: number;
    textY: number;
    helpX: number;
    helpY: number;
  };
  items: {
    startX: number;
    startY: number;
    stepX: number;
    stepY: number;
    columns: number;
    width: number;
    height: number;
    fontSize: number;
  };
  fuse: {
    centerX: number;
    y: number;
  };
  mute: {
    x: number;
    y: number;
    width: number;
    height: number;
    fontSize: number;
  };
  power: {
    textX: number;
    textY: number;
    gaugeX: number;
    gaugeY: number;
    gaugeWidth: number;
    gaugeHeight: number;
    markerLabelY: number;
    labelsY: number;
    helpX: number;
    helpY: number;
  };
  fire: { x: number; y: number; width: number; height: number; fontSize: number };
};

const standardLayout: TankBattleLayout = {
  mode: "standard",
  width: 1000,
  height: 800,
  battleWidth: 1000,
  battleHeight: 600,
  aimWidth: 1000,
  aimHeight: 600,
  hudCenterX: 500,
  playerRightX: 972,
  move: {
    leftX: 46,
    rightX: 104,
    y: 650,
    buttonWidth: 50,
    buttonHeight: 54
  },
  angle: {
    minusX: 164,
    plusX: 280,
    y: 650,
    buttonWidth: 46,
    buttonHeight: 54,
    textX: 222,
    textY: 642,
    helpX: 162,
    helpY: 688
  },
  items: {
    startX: 358,
    startY: 652,
    stepX: 94,
    stepY: 0,
    columns: 6,
    width: 88,
    height: 70,
    fontSize: 11
  },
  fuse: {
    centerX: 500,
    y: 576
  },
  mute: {
    x: 936,
    y: 652,
    width: 104,
    height: 62,
    fontSize: 13
  },
  power: {
    textX: 36,
    textY: 746,
    gaugeX: 166,
    gaugeY: 746,
    gaugeWidth: 488,
    gaugeHeight: 20,
    markerLabelY: 720,
    labelsY: 776,
    helpX: 410,
    helpY: 776
  },
  fire: { x: 838, y: 753, width: 276, height: 64, fontSize: 20 }
};

const compactLandscapeLayout: TankBattleLayout = {
  mode: "compact-landscape",
  width: 1500,
  height: 800,
  battleWidth: 1000,
  battleHeight: 600,
  aimWidth: 1000,
  aimHeight: 600,
  hudCenterX: 500,
  playerRightX: 972,
  move: {
    leftX: 1084,
    rightX: 1172,
    y: 124,
    buttonWidth: 76,
    buttonHeight: 84
  },
  angle: {
    minusX: 1296,
    plusX: 1428,
    y: 124,
    buttonWidth: 74,
    buttonHeight: 84,
    textX: 1362,
    textY: 66,
    helpX: 1250,
    helpY: 186
  },
  items: {
    startX: 1094,
    startY: 272,
    stepX: 154,
    stepY: 84,
    columns: 3,
    width: 142,
    height: 74,
    fontSize: 12
  },
  fuse: {
    centerX: 500,
    y: 576
  },
  mute: {
    x: 118,
    y: 656,
    width: 188,
    height: 62,
    fontSize: 16
  },
  power: {
    textX: 1038,
    textY: 494,
    gaugeX: 1110,
    gaugeY: 486,
    gaugeWidth: 344,
    gaugeHeight: 24,
    markerLabelY: 448,
    labelsY: 530,
    helpX: 1282,
    helpY: 556
  },
  fire: { x: 1250, y: 687, width: 420, height: 144, fontSize: 22 }
};

const compactLandscapeQuery = "(orientation: landscape) and (max-height: 520px)";
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
const ANGLE_MIN = 10;
const ANGLE_MAX = 80;
const EXPLOSION_ANIM_MS = 520;
const FIRE_POSE_MS = 420;
const HIT_POSE_MS = 460;
const MAX_WIND_SPEED = 12;
const MOVE_STEP_PX = 20;
const MOVE_SEND_INTERVAL_MS = 95;

const TEX_SKY = "tb-sky-backdrop";
const TEX_MOUNTAINS = "tb-parallax-mountains";
const TEX_CLOUDS = "tb-clouds";
const TEX_TERRAIN_TILE = "tb-terrain-tile";
const TEX_TERRAIN_CANVAS = "tb-terrain-canvas";
const TEX_TANKS = "tb-tanks";
const TEX_WEAPONS = "tb-weapons";
const TEX_EXPLOSION = "tb-explosion";
const TEX_ITEMS = "tb-items";
const TEX_SUPPLY_PLANE = "tb-supply-plane";
const TEX_CRATE_PARACHUTE = "tb-crate-parachute";
const TEX_SUPPLY_CRATE = "tb-supply-crate";
const TEX_GRENADE = "tb-grenade";
const TEX_SCATTER_MISSILE = "tb-scatter-missile";
const TEX_SCATTER_SUBMISSILE = "tb-scatter-submissile";

const TANK_SPRITE_SCALE = 0.72;
const TANK_GROUND_ORIGIN_Y = 108 / 128;
const BARREL_SPRITE_SCALE = 0.52;
const BARREL_PIVOT_ORIGIN_X = 25 / 128;

const weaponOrder: readonly TankItemSelection[] = ["none", "grenade", "scatter", "megaBlast", "warhead", "scope"];

const weaponLabels: Record<TankItemSelection, string> = {
  none: "기본 포탄",
  grenade: "수류탄",
  scatter: "산탄",
  megaBlast: "광역 폭탄",
  warhead: "고폭탄",
  scope: "스코프"
};

export function mountGame(container: HTMLElement, context: GameClientContext): MountedGameClient {
  const callbacks = {
    sendAction: context.sendAction,
    requestPlayAgain: context.requestPlayAgain,
    leaveFinishedGame: context.leaveFinishedGame
  };
  let client = toTankBattleClient(context, callbacks, undefined);
  const surface = document.createElement("div");
  surface.className = "game-contained-surface tank-battle-game";
  container.replaceChildren(surface);

  const layoutMedia = window.matchMedia(compactLandscapeQuery);
  let scene: TankBattleScene;
  let game: Phaser.Game;
  let chatOpen = false;
  let destroyed = false;
  let layout = layoutMedia.matches ? compactLandscapeLayout : standardLayout;
  const gameUi = createGameUi(container, context, context);
  const syncPresentation = (): void => {
    if (destroyed) return;
    syncResultDialog(gameUi, client, scene.hasPendingPresentation);
    if (!scene.hasPendingPresentation) handleLayoutChange();
  };
  const startPhaser = (localState?: TankBattleLocalState): void => {
    scene = new TankBattleScene(() => client, layout, () => queueMicrotask(syncPresentation), localState);
    game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: surface,
      width: layout.width,
      height: layout.height,
      backgroundColor: "#0a1228",
      render: { antialias: true, pixelArt: false, roundPixels: false },
      scale: {
        mode: Phaser.Scale.FIT,
        autoCenter: Phaser.Scale.CENTER_BOTH,
        width: layout.width,
        height: layout.height
      },
      scene: [scene]
    });
    if (chatOpen && game.input.keyboard) game.input.keyboard.enabled = false;
  };
  const handleChatOpenChange = (event: Event): void => {
    chatOpen = (event as CustomEvent<{ open: boolean }>).detail.open;
    if (game.input.keyboard) game.input.keyboard.enabled = !chatOpen;
  };
  container.addEventListener("bighouse-chat-open-change", handleChatOpenChange);
  const handleLayoutChange = (): void => {
    const nextLayout = layoutMedia.matches ? compactLandscapeLayout : standardLayout;
    if (layout === nextLayout || scene.hasPendingPresentation) return;
    layout = nextLayout;
    const localState = scene.captureLocalState();
    scene.prepareDestroy();
    game.destroy(true, false);
    surface.replaceChildren();
    startPhaser(localState);
  };
  startPhaser();
  syncPresentation();
  layoutMedia.addEventListener("change", handleLayoutChange);
  container.classList.add("tank-battle-host");

  return {
    update(nextContext) {
      const previous = client;
      client = toTankBattleClient({ ...context, ...nextContext }, callbacks, previous);
      gameUi.update(nextContext);
      scene.applySnapshot(client, previous);
      syncPresentation();
    },
    destroy() {
      destroyed = true;
      container.classList.remove("tank-battle-host");
      layoutMedia.removeEventListener("change", handleLayoutChange);
      container.removeEventListener("bighouse-chat-open-change", handleChatOpenChange);
      gameUi.destroy();
      scene.prepareDestroy();
      game.destroy(true, false);
      surface.remove();
    }
  };
}

class TankBattleScene extends Phaser.Scene {
  private readonly getClient: () => TankBattleClient;
  private readonly layout: TankBattleLayout;
  private readonly audio: TankBattleAudioController = createTankBattleAudio();

  private skyImage?: Phaser.GameObjects.Image;
  private mountainImage?: Phaser.GameObjects.Image;
  private cloudSprites: Phaser.GameObjects.Sprite[] = [];
  private cloudStates: DriftingCloud[] = [];
  private windStreaks: WindStreak[] = [];
  private windStreakGraphics?: Phaser.GameObjects.Graphics;

  private terrainCanvasTexture?: Phaser.Textures.CanvasTexture;
  private terrainImage?: Phaser.GameObjects.Image;
  private terrainFallbackGraphics?: Phaser.GameObjects.Graphics;
  private initialTerrain: number[] = [];
  private lastTerrainSignature = "";

  private readonly tankVisuals = new Map<string, TankVisual>();
  private readonly crateVisuals = new Map<number, CrateVisual>();
  private readonly detonatedCrateVisualIds = new Set<number>();
  private tankOverlayGraphics?: Phaser.GameObjects.Graphics;
  private previewGraphics?: Phaser.GameObjects.Graphics;
  private hudGraphics?: Phaser.GameObjects.Graphics;
  private windGraphics?: Phaser.GameObjects.Graphics;
  private turnTimerGraphics?: Phaser.GameObjects.Graphics;
  private powerGaugeGraphics?: Phaser.GameObjects.Graphics;
  private projectileSprite?: Phaser.GameObjects.Sprite;
  private extraProjectileImage?: Phaser.GameObjects.Image;
  private grenadeCountdownBg?: Phaser.GameObjects.Arc;
  private grenadeCountdownText?: Phaser.GameObjects.Text;

  private statusText?: Phaser.GameObjects.Text;
  private windText?: Phaser.GameObjects.Text;
  private gravityText?: Phaser.GameObjects.Text;
  private angleText?: Phaser.GameObjects.Text;
  private powerText?: Phaser.GameObjects.Text;
  private lastPowerText?: Phaser.GameObjects.Text;
  private playerTexts: Phaser.GameObjects.Text[] = [];
  private weaponButtons = new Map<TankItemSelection, BattleButton>();
  private moveButtons: BattleButton[] = [];
  private angleButtons: BattleButton[] = [];
  private fuseContainer?: Phaser.GameObjects.Container;
  private fuseButtons = new Map<number, BattleButton>();
  private fireButton?: BattleButton;
  private muteButton?: BattleButton;

  private selectedItem: TankItemSelection = "none";
  private grenadeFuse = GRENADE_FUSE_DEFAULT;
  private angle = 45;
  private power = 55;
  private lastOwnShotPower: number | undefined;
  private chargeStartedAt: number | undefined;
  private chargingPointerId: number | undefined;
  private awaitingSnapshot = false;
  private awaitingKind: "move" | "fire" | undefined;
  private pendingFireAfterMove: Record<string, unknown> | undefined;
  private shotAnimation: ShotAnimation | undefined;
  private readonly shotAnimationQueue: QueuedShotAnimation[] = [];
  private readonly activeExplosions: ActiveExplosion[] = [];
  private activeAirdrop: AirdropAnimation | undefined;
  private seenAirdropId: number | undefined;
  private readonly tankFireTimes = new Map<string, number>();
  private readonly tankHitTimes = new Map<string, number>();
  private readonly tankMoveTimes = new Map<string, number>();
  private readonly shownDamageShotIds = new Set<number>();
  private readonly damageLabels = new Set<Phaser.GameObjects.Text>();
  private seenShotId: number | undefined;
  private playedOutcomeKey: string | undefined;
  private lastUiSecond = -1;
  private lastSmokeEmitAt = 0;

  private readonly heldAngleKeys = new Set<string>();
  private angleHoldStartedAt: number | undefined;
  private nextGearCreakAt = 0;

  private readonly heldMoveKeys = new Set<string>();
  private heldMoveButtonDir: -1 | 0 | 1 = 0;
  private nextMoveSendAt = 0;
  private nextMoveAudioAt = 0;
  private lastMoveDustAt = 0;

  private activeAimPointerId: number | undefined;
  private flightSafetyTimer: Phaser.Time.TimerEvent | undefined;
  private soundingShotId: number | undefined;

  private reducedMotion = false;
  private reducedMotionMedia?: MediaQueryList;
  private handleReducedMotionChange?: (event: MediaQueryListEvent) => void;

  constructor(
    getClient: () => TankBattleClient,
    layout: TankBattleLayout,
    private readonly onPresentationComplete: () => void,
    localState?: TankBattleLocalState
  ) {
    super({ key: "tank-battle" });
    this.getClient = getClient;
    this.layout = layout;
    const view = getClient().publicView;
    this.seenShotId = view.lastShot?.id;
    this.seenAirdropId = view.lastAirdrop?.id;
    if (view.lastShot?.resolved) this.shownDamageShotIds.add(view.lastShot.id);
    if (view.roomPhase === "active" && view.lastShot && !view.lastShot.resolved) {
      this.shotAnimationQueue.push({ shot: view.lastShot, baseView: clonePublicView(view) });
    }
    if (localState) {
      this.selectedItem = localState.selectedItem;
      this.angle = localState.angle;
      this.power = localState.power;
      this.grenadeFuse = localState.grenadeFuse;
      this.lastOwnShotPower = localState.lastOwnShotPower;
    }
  }

  get hasPendingPresentation(): boolean {
    return Boolean(this.shotAnimation || this.shotAnimationQueue.length || this.damageLabels.size);
  }

  captureLocalState(): TankBattleLocalState {
    return {
      selectedItem: this.selectedItem,
      angle: this.angle,
      power: this.power,
      grenadeFuse: this.grenadeFuse,
      ...(this.lastOwnShotPower === undefined ? {} : { lastOwnShotPower: this.lastOwnShotPower })
    };
  }

  preload(): void {
    this.load.image(TEX_SKY, skyBackdropUrl);
    this.load.image(TEX_MOUNTAINS, parallaxMountainsUrl);
    this.load.image(TEX_TERRAIN_TILE, terrainTileUrl);
    this.load.image(TEX_SUPPLY_PLANE, supplyPlaneUrl);
    this.load.image(TEX_CRATE_PARACHUTE, supplyCrateParachuteUrl);
    this.load.image(TEX_SUPPLY_CRATE, supplyCrateUrl);
    this.load.image(TEX_GRENADE, grenadeSpriteUrl);
    this.load.image(TEX_SCATTER_MISSILE, scatterMissileSpriteUrl);
    this.load.image(TEX_SCATTER_SUBMISSILE, scatterSubmissileUrl);
    this.load.spritesheet(TEX_CLOUDS, cloudsSheetUrl, {
      frameWidth: CLOUDS_SHEET_SPEC.frameWidth,
      frameHeight: CLOUDS_SHEET_SPEC.frameHeight
    });
    this.load.spritesheet(TEX_TANKS, tanksSheetUrl, {
      frameWidth: TANK_SHEET_SPEC.frameWidth,
      frameHeight: TANK_SHEET_SPEC.frameHeight
    });
    this.load.spritesheet(TEX_WEAPONS, barrelProjectileSheetUrl, {
      frameWidth: BARREL_PROJECTILE_SHEET_SPEC.frameWidth,
      frameHeight: BARREL_PROJECTILE_SHEET_SPEC.frameHeight
    });
    this.load.spritesheet(TEX_EXPLOSION, explosionSheetUrl, {
      frameWidth: EXPLOSION_SHEET_SPEC.frameWidth,
      frameHeight: EXPLOSION_SHEET_SPEC.frameHeight
    });
    this.load.spritesheet(TEX_ITEMS, itemsSheetUrl, {
      frameWidth: ITEMS_SHEET_SPEC.frameWidth,
      frameHeight: ITEMS_SHEET_SPEC.frameHeight
    });
  }

  create(): void {
    this.setupReducedMotion();
    this.createSkyBackdrop();
    this.createTerrainLayer();
    this.tankOverlayGraphics = this.add.graphics().setDepth(5.5);
    this.previewGraphics = this.add.graphics().setDepth(3);
    this.hudGraphics = this.add.graphics().setDepth(10);
    this.windGraphics = this.add.graphics().setDepth(11);
    this.turnTimerGraphics = this.add.graphics().setDepth(11.5);
    this.projectileSprite = this.add
      .sprite(0, 0, TEX_WEAPONS, PROJECTILE_FRAME_BY_ITEM.none)
      .setScale(0.46)
      .setDepth(7)
      .setVisible(false);
    this.extraProjectileImage = this.add
      .image(0, 0, TEX_GRENADE)
      .setScale(0.32)
      .setDepth(7.2)
      .setVisible(false);
    this.grenadeCountdownBg = this.add
      .circle(0, 0, 14, 0x091224, 0.9)
      .setStrokeStyle(2.5, 0xfde047, 1)
      .setDepth(9.4)
      .setVisible(false);
    this.grenadeCountdownText = this.add
      .text(0, 0, "", {
        fontFamily: "Inter, Pretendard, system-ui, sans-serif",
        fontSize: "16px",
        fontStyle: "bold",
        color: "#fde047",
        stroke: "#091224",
        strokeThickness: 4
      })
      .setOrigin(0.5)
      .setDepth(9.5)
      .setVisible(false);

    this.createParticleTextures();
    this.createHud();
    this.createControls();
    this.createFuseSelector();

    const initialView = this.getClient().publicView;
    this.initialTerrain = [...initialView.terrain];
    const initialShot = initialView.lastShot;
    const queued = this.shotAnimationQueue.shift();
    if (queued) this.beginShotAnimation(queued);
    if (initialShot?.shooterPlayerId === this.getClient().playerId) {
      this.lastOwnShotPower = initialShot.power;
    }
    this.renderAll();

    this.input.on("pointerdown", this.handleBattlefieldPointerDown, this);
    this.input.on("pointermove", this.handleBattlefieldPointerMove, this);
    this.input.on("pointerup", this.handleGlobalPointerUp, this);
    this.input.on("gameout", this.handleGameOut, this);
    this.input.keyboard?.on("keydown", this.handleKeyDown, this);
    this.input.keyboard?.on("keyup", this.handleKeyUp, this);
    this.input.keyboard?.on("keydown-SPACE", this.handleSpaceDown, this);
    this.input.keyboard?.on("keyup-SPACE", this.handleSpaceUp, this);
    this.game.events.on(Phaser.Core.Events.BLUR, this.handleBlur, this);
  }

  update(time: number, delta: number): void {
    this.updateHeldMove(time);
    this.updateHeldAngle(time, delta);
    if (this.chargeStartedAt !== undefined) {
      this.power = chargedPower(time - this.chargeStartedAt);
      this.renderPowerAndPreview();
    }
    if (this.shotAnimation) {
      this.updateShotAnimation(time);
    }
    if (this.activeAirdrop) {
      this.updateAirdropAnimation(time);
    }
    this.updateAtmosphere(time, delta);
    this.updateTanksTick(time, delta);
    this.updateCratesTick(time);
    this.updateExplosions(time);
    this.emitDamagedTankSmoke(time);

    const quarter = Math.floor(time / 125);
    if (quarter !== this.lastUiSecond) {
      this.lastUiSecond = quarter;
      this.renderStatus();
    }
  }

  applySnapshot(next: TankBattleClient, previous: TankBattleClient): void {
    if (next.version !== previous.version) {
      this.awaitingSnapshot = false;
      this.awaitingKind = undefined;
      if (this.pendingFireAfterMove && this.canAim()) {
        const queuedPayload = this.pendingFireAfterMove;
        this.pendingFireAfterMove = undefined;
        this.awaitingSnapshot = true;
        this.awaitingKind = "fire";
        this.tankFireTimes.set(next.playerId, this.time.now);
        this.startFlightAudio(next.publicView.turnNumber, (queuedPayload.item as TankItemSelection) ?? "none");
        next.sendAction({ type: "fire", payload: queuedPayload });
      }
    } else if (
      this.awaitingSnapshot &&
      (next.actionErrorRevision !== previous.actionErrorRevision || (previous.connected && !next.connected))
    ) {
      this.awaitingSnapshot = false;
      this.awaitingKind = undefined;
      this.pendingFireAfterMove = undefined;
      this.stopFlightAudio();
      this.renderPowerAndPreview();
      this.refreshButtonStyles();
    }

    // Detect tank movement / fall / crate pickup outside shot animations
    if (this.sys.isActive()) {
      for (const nextTank of next.publicView.players) {
        const prevTank = previous.publicView.players.find((p) => p.playerId === nextTank.playerId);
        if (!prevTank) continue;
        if (Math.abs(nextTank.x - prevTank.x) > 0.5) {
          this.tankMoveTimes.set(nextTank.playerId, this.time.now);
        }
        // Detect fall damage / abyss fall during movement
        if (!this.shotAnimation && nextTank.y - prevTank.y > 30) {
          this.audio.playTankFall();
          if (nextTank.health <= 0 && prevTank.health > 0) {
            this.spawnFloatingBanner(nextTank.x, Math.min(this.layout.battleHeight - 40, prevTank.y - 20), "낙사!", "#fb7185", "24px");
          } else if (nextTank.health < prevTank.health) {
            this.spawnFloatingBanner(nextTank.x, nextTank.y - 76, `추락 -${prevTank.health - nextTank.health}`, "#fb923c", "19px");
          }
        }
        // Detect supply crate pickup
        const items: TankItem[] = ["grenade", "scatter", "megaBlast", "warhead", "scope"];
        for (const item of items) {
          const prevCount = prevTank.itemCounts?.[item] ?? 0;
          const nextCount = nextTank.itemCounts?.[item] ?? 0;
          if (nextCount > prevCount) {
            this.audio.playCratePickup();
            this.spawnFloatingBanner(nextTank.x, nextTank.y - 84, `+1 ${weaponLabels[item]}!`, "#fde047", "19px");
          }
        }
      }
    }

    // Detect new airdrop event and launch airplane flyby + parachute animation
    const airdrop = next.publicView.lastAirdrop;
    if (airdrop && airdrop.id !== this.seenAirdropId) {
      this.seenAirdropId = airdrop.id;
      if (this.sys.isActive()) {
        this.beginAirdropAnimation(airdrop);
      }
    }

    const shot = next.publicView.lastShot;
    if (!shot) {
      this.seenShotId = undefined;
      this.shownDamageShotIds.clear();
      this.playedOutcomeKey = undefined;
      if (previous.publicView.lastShot && next.publicView.turnNumber <= 1) {
        this.shotAnimationQueue.length = 0;
        this.clearActiveShotVisuals();
        this.shotAnimation = undefined;
        this.stopFlightAudio();
        this.clearAirdropAnimation();
        this.seenAirdropId = next.publicView.lastAirdrop?.id;
        for (const label of this.damageLabels) {
          this.tweens.killTweensOf(label);
          label.destroy();
        }
        this.damageLabels.clear();
        this.lastOwnShotPower = undefined;
        this.power = 55;
        this.angle = 45;
        this.initialTerrain = [...next.publicView.terrain];
        this.lastTerrainSignature = "";
      }
    } else if (shot.shooterPlayerId === next.playerId) {
      this.lastOwnShotPower = shot.power;
    }

    if (shot && shot.id !== this.seenShotId) {
      this.seenShotId = shot.id;
      const nextAnimation = {
        shot,
        baseView: clonePublicView(previous.publicView)
      };
      if (!this.sys.isActive() || this.shotAnimation) {
        this.shotAnimationQueue.push(nextAnimation);
      } else {
        this.beginShotAnimation(nextAnimation);
      }
    }

    if (!this.sys.isActive()) return;

    if (shot?.resolved && shot.damage.length > 0 && !this.shownDamageShotIds.has(shot.id) && !this.shotAnimation) {
      this.presentShotDamage(shot, next.publicView);
    }

    if (next.publicView.result && !this.hasPendingPresentation) {
      this.playMatchOutcomeSound(next);
    }

    this.ensureSelectedItemAvailable();
    this.renderAll();
  }

  prepareDestroy(): void {
    this.cancelCharge();
    this.stopAngleAdjustment();
    this.stopMoveInput();
    this.activeAimPointerId = undefined;
    this.shotAnimationQueue.length = 0;
    if (this.reducedMotionMedia && this.handleReducedMotionChange) {
      this.reducedMotionMedia.removeEventListener("change", this.handleReducedMotionChange);
    }
    if (!this.sys.isActive()) {
      this.audio.destroy();
      return;
    }
    this.input.off("pointerdown", this.handleBattlefieldPointerDown, this);
    this.input.off("pointermove", this.handleBattlefieldPointerMove, this);
    this.input.off("pointerup", this.handleGlobalPointerUp, this);
    this.input.off("gameout", this.handleGameOut, this);
    this.input.keyboard?.off("keydown", this.handleKeyDown, this);
    this.input.keyboard?.off("keyup", this.handleKeyUp, this);
    this.input.keyboard?.off("keydown-SPACE", this.handleSpaceDown, this);
    this.input.keyboard?.off("keyup-SPACE", this.handleSpaceUp, this);
    this.game.events.off(Phaser.Core.Events.BLUR, this.handleBlur, this);
    this.flightSafetyTimer?.remove(false);
    this.flightSafetyTimer = undefined;
    this.clearActiveShotVisuals();
    this.clearAirdropAnimation();
    this.audio.destroy();
    this.tweens.killAll();
    this.time.removeAllEvents();
    for (const exp of this.activeExplosions) exp.sprite.destroy();
    this.activeExplosions.length = 0;
    for (const visual of this.crateVisuals.values()) visual.container.destroy();
    this.crateVisuals.clear();
    if (this.textures.exists(TEX_TERRAIN_CANVAS)) {
      this.textures.remove(TEX_TERRAIN_CANVAS);
    }
  }

  private setupReducedMotion(): void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    this.reducedMotionMedia = window.matchMedia(reducedMotionQuery);
    this.reducedMotion = this.reducedMotionMedia.matches;
    this.handleReducedMotionChange = (event: MediaQueryListEvent) => {
      this.reducedMotion = event.matches;
    };
    this.reducedMotionMedia.addEventListener("change", this.handleReducedMotionChange);
  }

  private createSkyBackdrop(): void {
    const bw = this.layout.battleWidth;
    const bh = this.layout.battleHeight;

    if (this.textures.exists(TEX_SKY)) {
      this.skyImage = this.add.image(0, 0, TEX_SKY).setOrigin(0, 0).setDisplaySize(bw, bh).setDepth(0);
    }
    if (this.textures.exists(TEX_MOUNTAINS)) {
      this.mountainImage = this.add
        .image(bw / 2, bh - 26, TEX_MOUNTAINS)
        .setOrigin(0.5, 1)
        .setDisplaySize(bw + 40, 320)
        .setDepth(0.4);
    }

    this.cloudStates = createInitialClouds(bw);
    this.cloudSprites = this.cloudStates.map((cloud) =>
      this.add
        .sprite(cloud.x, cloud.y, TEX_CLOUDS, cloud.frame)
        .setScale(cloud.scale)
        .setAlpha(cloud.alpha)
        .setDepth(0.7)
    );

    this.windStreaks = createInitialWindStreaks(bw, bh);
    this.windStreakGraphics = this.add.graphics().setDepth(0.85);
  }

  private createTerrainLayer(): void {
    const bw = this.layout.battleWidth;
    const bh = this.layout.battleHeight;
    if (this.textures.exists(TEX_TERRAIN_CANVAS)) {
      this.textures.remove(TEX_TERRAIN_CANVAS);
    }
    const canvasTex = this.textures.createCanvas(TEX_TERRAIN_CANVAS, bw, bh);
    if (canvasTex) {
      this.terrainCanvasTexture = canvasTex;
      this.terrainImage = this.add.image(0, 0, TEX_TERRAIN_CANVAS).setOrigin(0, 0).setDepth(2);
    } else {
      this.terrainFallbackGraphics = this.add.graphics().setDepth(2);
    }
  }

  private createHud(): void {
    const layout = this.layout;
    const style: Phaser.Types.GameObjects.Text.TextStyle = {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      color: "#f8fbff",
      stroke: "#091224",
      strokeThickness: 3
    };
    this.statusText = this.add.text(layout.hudCenterX, 114, "", { ...style, fontSize: "18px", fontStyle: "bold" }).setOrigin(0.5).setDepth(12);
    this.windText = this.add.text(layout.hudCenterX, 20, "", { ...style, fontSize: "16px", fontStyle: "bold" }).setOrigin(0.5).setDepth(12);
    this.gravityText = this.add.text(layout.hudCenterX, 70, "", { ...style, fontSize: "12px", color: "#cfe4ff", strokeThickness: 2 }).setOrigin(0.5).setDepth(12);
    this.playerTexts = [
      this.add.text(28, 20, "", { ...style, fontSize: "16px", fontStyle: "bold" }).setDepth(12),
      this.add.text(layout.playerRightX, 20, "", { ...style, fontSize: "16px", fontStyle: "bold", align: "right" }).setOrigin(1, 0).setDepth(12)
    ];
  }

  private createControls(): void {
    const layout = this.layout;
    this.drawControlsBackground();

    // Tank movement buttons (◀ / ▶) for touch/mouse alongside ← → cursor keys
    const moveLeft = this.createButton(
      layout.move.leftX,
      layout.move.y,
      layout.move.buttonWidth,
      layout.move.buttonHeight,
      "◀",
      () => undefined,
      22
    );
    const moveRight = this.createButton(
      layout.move.rightX,
      layout.move.y,
      layout.move.buttonWidth,
      layout.move.buttonHeight,
      "▶",
      () => undefined,
      22
    );
    moveLeft.container.on("pointerdown", () => {
      if (!this.canAim()) return;
      this.heldMoveButtonDir = -1;
      this.nextMoveSendAt = 0;
    });
    moveRight.container.on("pointerdown", () => {
      if (!this.canAim()) return;
      this.heldMoveButtonDir = 1;
      this.nextMoveSendAt = 0;
    });
    moveLeft.container.on("pointerup", () => {
      if (this.heldMoveButtonDir === -1) this.heldMoveButtonDir = 0;
    });
    moveRight.container.on("pointerup", () => {
      if (this.heldMoveButtonDir === 1) this.heldMoveButtonDir = 0;
    });
    moveLeft.container.on("pointerout", () => {
      if (this.heldMoveButtonDir === -1) this.heldMoveButtonDir = 0;
    });
    moveRight.container.on("pointerout", () => {
      if (this.heldMoveButtonDir === 1) this.heldMoveButtonDir = 0;
    });
    this.moveButtons = [moveLeft, moveRight];

    const minus = this.createButton(
      layout.angle.minusX,
      layout.angle.y,
      layout.angle.buttonWidth,
      layout.angle.buttonHeight,
      "▼",
      () => this.changeAngle(-2),
      20
    );
    const plus = this.createButton(
      layout.angle.plusX,
      layout.angle.y,
      layout.angle.buttonWidth,
      layout.angle.buttonHeight,
      "▲",
      () => this.changeAngle(2),
      20
    );
    this.angleButtons = [minus, plus];
    this.angleText = this.add.text(layout.angle.textX, layout.angle.textY, "", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "17px",
      fontStyle: "bold",
      color: "#ffffff",
      align: "center"
    }).setOrigin(0.5).setDepth(14);
    this.add.text(layout.angle.helpX, layout.angle.helpY, "←→ 이동  ·  ↑↓ 각도  ·  1~5 수류탄 초", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "11px",
      fontStyle: "bold",
      color: "#a9d8ff",
      align: "center"
    }).setOrigin(0.5).setDepth(14);

    weaponOrder.forEach((item, index) => {
      const col = index % layout.items.columns;
      const row = Math.floor(index / layout.items.columns);
      const button = this.createWeaponButton(
        layout.items.startX + col * layout.items.stepX,
        layout.items.startY + row * layout.items.stepY,
        layout.items.width,
        layout.items.height,
        item,
        () => this.selectItem(item),
        layout.items.fontSize
      );
      this.weaponButtons.set(item, button);
    });

    this.muteButton = this.createButton(
      layout.mute.x,
      layout.mute.y,
      layout.mute.width,
      layout.mute.height,
      this.muteButtonLabel(),
      () => this.handleToggleMute(),
      layout.mute.fontSize,
      true,
      true
    );

    this.powerGaugeGraphics = this.add.graphics().setDepth(13);
    this.powerText = this.add.text(layout.power.textX, layout.power.textY, "", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "22px",
      fontStyle: "bold",
      color: "#ffffff"
    }).setOrigin(0, 0.5).setDepth(14);
    this.lastPowerText = this.add.text(layout.power.gaugeX, layout.power.markerLabelY, "", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "12px",
      fontStyle: "bold",
      color: "#fde68a",
      backgroundColor: "#422006",
      padding: { x: 5, y: 2 }
    }).setOrigin(0.5).setDepth(14).setVisible(false);
    this.add.text(layout.power.gaugeX, layout.power.labelsY, "10", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "12px",
      fontStyle: "bold",
      color: "#b9d9ff"
    }).setOrigin(0.5).setDepth(14);
    this.add.text(layout.power.helpX, layout.power.helpY, "Space / 버튼을 길게 눌러 충전", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "12px",
      fontStyle: "bold",
      color: "#b9d9ff"
    }).setOrigin(0.5).setDepth(14);
    this.add.text(layout.power.gaugeX + layout.power.gaugeWidth, layout.power.labelsY, "100", {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: "12px",
      fontStyle: "bold",
      color: "#b9d9ff"
    }).setOrigin(0.5).setDepth(14);

    this.fireButton = this.createButton(
      layout.fire.x,
      layout.fire.y,
      layout.fire.width,
      layout.fire.height,
      "발사 · 길게 눌러 충전",
      () => undefined,
      layout.fire.fontSize
    );
    this.fireButton.container.on("pointerdown", (pointer: Phaser.Input.Pointer) => this.startCharge(pointer.id));
  }

  private createFuseSelector(): void {
    const { centerX, y } = this.layout.fuse;
    const panelWidth = 394;
    const panelHeight = 36;
    const bg = this.add
      .rectangle(0, 0, panelWidth, panelHeight, 0x071226, 0.92)
      .setStrokeStyle(2, 0xfbbf24, 0.95);
    const caption = this.add
      .text(-panelWidth / 2 + 14, 0, "수류탄 폭발 시간 (키 1~5)", {
        fontFamily: "Inter, Pretendard, system-ui, sans-serif",
        fontSize: "12px",
        fontStyle: "bold",
        color: "#fde68a"
      })
      .setOrigin(0, 0.5);

    const children: Phaser.GameObjects.GameObject[] = [bg, caption];
    for (let sec = GRENADE_FUSE_MIN; sec <= GRENADE_FUSE_MAX; sec += 1) {
      const bx = 20 + (sec - 1) * 42;
      const btnBg = this.add.rectangle(bx, 0, 36, 26, 0x1e293b, 1).setStrokeStyle(1.5, 0x64748b, 0.9);
      const btnLabel = this.add
        .text(bx, 0, `${sec}초`, {
          fontFamily: "Inter, Pretendard, system-ui, sans-serif",
          fontSize: "12px",
          fontStyle: "bold",
          color: "#f8fafc"
        })
        .setOrigin(0.5);
      const hitArea = this.add.container(bx, 0).setSize(36, 26).setInteractive({ useHandCursor: true });
      hitArea.on("pointerdown", (_p: Phaser.Input.Pointer, _lx: number, _ly: number, event: Phaser.Types.Input.EventData) => {
        void this.audio.unlock();
        event.stopPropagation();
        if (!this.canAim()) return;
        this.setGrenadeFuse(sec);
      });
      children.push(btnBg, btnLabel, hitArea);
      this.fuseButtons.set(sec, { container: hitArea, background: btnBg, label: btnLabel });
    }

    this.fuseContainer = this.add.container(centerX, y, children).setDepth(15).setVisible(false);
  }

  private drawControlsBackground(): void {
    const graphics = this.hudGraphics;
    if (!graphics) return;
    graphics.clear();

    // Sleek dark glass HUD pills over the twilight battlefield sky
    const centerX = this.layout.hudCenterX;
    graphics
      .fillStyle(0x071226, 0.76)
      .fillRoundedRect(centerX - 138, 6, 276, 90, 14)
      .lineStyle(1.5, 0x7dd3fc, 0.48)
      .strokeRoundedRect(centerX - 138, 6, 276, 90, 14)
      .fillStyle(0x071226, 0.7)
      .fillRoundedRect(14, 10, 232, 38, 11)
      .lineStyle(1.5, 0x49b6ff, 0.55)
      .strokeRoundedRect(14, 10, 232, 38, 11)
      .fillStyle(0x071226, 0.7)
      .fillRoundedRect(this.layout.battleWidth - 246, 10, 232, 38, 11)
      .lineStyle(1.5, 0xff6b5f, 0.55)
      .strokeRoundedRect(this.layout.battleWidth - 246, 10, 232, 38, 11);

    if (this.layout.mode === "compact-landscape") {
      graphics
        .fillStyle(0x07101f, 1)
        .fillRect(this.layout.battleWidth, 0, this.layout.width - this.layout.battleWidth, this.layout.height)
        .fillRect(0, this.layout.battleHeight, this.layout.battleWidth, this.layout.height - this.layout.battleHeight)
        .lineStyle(3, 0x7dd3fc, 0.8)
        .lineBetween(this.layout.battleWidth + 1, 0, this.layout.battleWidth + 1, this.layout.height)
        .lineBetween(0, this.layout.battleHeight + 1, this.layout.battleWidth, this.layout.battleHeight + 1)
        .fillStyle(0x073e78, 0.96)
        .fillRoundedRect(1020, 28, 460, 178, 18)
        .lineStyle(3, 0x22d3ee, 1)
        .strokeRoundedRect(1020, 28, 460, 178, 18)
        .fillStyle(0x0b2039, 1)
        .fillRoundedRect(1020, 218, 460, 186, 18)
        .lineStyle(2, 0x38bdf8, 0.82)
        .strokeRoundedRect(1020, 218, 460, 186, 18)
        .fillStyle(0x0b2039, 1)
        .fillRoundedRect(1020, 416, 460, 164, 18)
        .lineStyle(2, 0x38bdf8, 0.82)
        .strokeRoundedRect(1020, 416, 460, 164, 18)
        .fillStyle(0x3a160c, 1)
        .fillRoundedRect(1020, 594, 460, 186, 18)
        .lineStyle(3, 0xfb923c, 1)
        .strokeRoundedRect(1020, 594, 460, 186, 18);
      return;
    }

    graphics
      .fillStyle(0x07101f, 1)
      .fillRect(0, this.layout.battleHeight, this.layout.width, this.layout.height - this.layout.battleHeight)
      .lineStyle(3, 0x7dd3fc, 0.8)
      .lineBetween(0, this.layout.battleHeight + 1, this.layout.width, this.layout.battleHeight + 1)
      .fillStyle(0x073e78, 0.96)
      .fillRoundedRect(12, 608, 298, 90, 14)
      .lineStyle(3, 0x22d3ee, 1)
      .strokeRoundedRect(12, 608, 298, 90, 14)
      .fillStyle(0x0b2039, 1)
      .fillRoundedRect(18, 708, 656, 82, 14)
      .lineStyle(2, 0x38bdf8, 0.82)
      .strokeRoundedRect(18, 708, 656, 82, 14)
      .fillStyle(0x3a160c, 1)
      .fillRoundedRect(688, 708, 300, 82, 14)
      .lineStyle(3, 0xfb923c, 1)
      .strokeRoundedRect(688, 708, 300, 82, 14);
  }

  private createWeaponButton(
    x: number,
    y: number,
    width: number,
    height: number,
    item: TankItemSelection,
    onPress: () => void,
    fontSize: number
  ): BattleButton {
    const background = this.add.rectangle(0, 0, width, height, 0x203250, 1).setStrokeStyle(2, 0x5475a3, 0.9);
    const isCompact = this.layout.mode === "compact-landscape";
    const iconY = isCompact ? -14 : -13;
    const iconSize = isCompact ? 36 : 32;
    let icon: Phaser.GameObjects.Sprite | Phaser.GameObjects.Image;
    if (item === "grenade") {
      icon = this.add.image(0, iconY, TEX_GRENADE).setDisplaySize(iconSize, iconSize);
    } else if (item === "scatter") {
      icon = this.add.image(0, iconY, TEX_SCATTER_MISSILE).setDisplaySize(iconSize + 8, iconSize - 2);
    } else if (item === "none") {
      icon = this.add.sprite(0, iconY, TEX_WEAPONS, PROJECTILE_FRAME_BY_ITEM.none).setDisplaySize(iconSize + 4, iconSize + 4);
    } else {
      icon = this.add.sprite(0, iconY, TEX_ITEMS, ITEM_ICON_FRAME[item]).setDisplaySize(iconSize, iconSize);
    }

    const label = this.add.text(0, isCompact ? 18 : 19, weaponLabels[item], {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: `${fontSize}px`,
      fontStyle: "bold",
      color: "#f8fbff",
      align: "center",
      lineSpacing: 1
    }).setOrigin(0.5);

    const container = this.add.container(x, y, [background, icon, label])
      .setDepth(14)
      .setSize(width, height)
      .setInteractive({ useHandCursor: true });
    container.on("pointerover", () => background.setFillStyle(0x2c4772, 1));
    container.on("pointerout", () => this.refreshButtonStyles());
    container.on("pointerdown", (_pointer: Phaser.Input.Pointer, _localX: number, _localY: number, event: Phaser.Types.Input.EventData) => {
      void this.audio.unlock();
      event.stopPropagation();
      if (!this.canAim()) return;
      triggerSelectionFeedback();
      onPress();
    });
    return { container, background, label, icon };
  }

  private createButton(
    x: number,
    y: number,
    width: number,
    height: number,
    text: string,
    onPress: () => void,
    fontSize = 18,
    addToScene = true,
    alwaysEnabled = false
  ): BattleButton {
    const background = this.add.rectangle(0, 0, width, height, 0x203250, 1).setStrokeStyle(1, 0x5475a3, 0.9);
    const label = this.add.text(0, 0, text, {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize: `${fontSize}px`,
      fontStyle: "bold",
      color: "#f8fbff",
      align: "center"
    }).setOrigin(0.5);
    const container = this.add.container(x, y, [background, label])
      .setDepth(14)
      .setSize(width, height)
      .setInteractive({ useHandCursor: true });
    container.on("pointerover", () => background.setFillStyle(0x2c4772, 1));
    container.on("pointerout", () => this.refreshButtonStyles());
    container.on("pointerdown", (_pointer: Phaser.Input.Pointer, _localX: number, _localY: number, event: Phaser.Types.Input.EventData) => {
      void this.audio.unlock();
      event.stopPropagation();
      if (!alwaysEnabled && addToScene && !this.canAim()) return;
      triggerSelectionFeedback();
      onPress();
    });
    if (!addToScene) {
      container.removeFromDisplayList();
      background.removeFromDisplayList();
      label.removeFromDisplayList();
    }
    return { container, background, label };
  }

  private muteButtonLabel(): string {
    return this.audio.isMuted() ? "🔇 음소거" : "🔊 사운드";
  }

  private handleToggleMute(): void {
    this.audio.toggleMute();
    this.muteButton?.label.setText(this.muteButtonLabel());
    this.refreshButtonStyles();
  }

  private renderAll(): void {
    if (!this.sys.isActive()) return;
    const view = this.getVisualView();
    this.drawTerrain(view);
    this.updateTanksTick(this.time.now, 16);
    this.updateCratesTick(this.time.now);
    this.renderStatus();
    this.renderPowerAndPreview();
    this.renderItems();
    this.refreshButtonStyles();
  }

  private getVisualView(): TankBattlePublicView {
    return this.shotAnimation?.baseView ?? this.getClient().publicView;
  }

  private beginShotAnimation(animation: QueuedShotAnimation, startedAt = performance.now()): void {
    this.clearActiveShotVisuals();
    this.shotAnimation = {
      ...animation,
      startedAt,
      lastTrailAt: 0,
      nextBounceIdx: 0,
      lastTickSecond: -1,
      splitTriggered: false,
      crateExplosionsTriggered: false,
      subSprites: [],
      subImpacted: (animation.shot.subShots ?? []).map(() => false),
      grenadeRotation: 0
    };
    this.tankFireTimes.set(animation.shot.shooterPlayerId, this.time.now);
    this.spawnMuzzleFlash(animation.shot, animation.baseView);
    if (this.soundingShotId !== animation.shot.id) {
      this.startFlightAudio(animation.shot.id, animation.shot.item);
    }
  }

  private clearActiveShotVisuals(): void {
    this.projectileSprite?.setVisible(false);
    this.extraProjectileImage?.setVisible(false);
    this.grenadeCountdownBg?.setVisible(false);
    this.grenadeCountdownText?.setVisible(false);
    if (this.shotAnimation) {
      for (const s of this.shotAnimation.subSprites) s.destroy();
      this.shotAnimation.subSprites.length = 0;
    }
    this.detonatedCrateVisualIds.clear();
  }

  private beginAirdropAnimation(record: AirdropRecord): void {
    this.clearAirdropAnimation();
    const bw = this.layout.battleWidth;
    const startPos = evaluateAirdropPlane(0, record.direction, bw, record.planeY, this.reducedMotion);
    const planeSprite = this.add
      .image(startPos.x, startPos.y, TEX_SUPPLY_PLANE)
      .setDisplaySize(134, 67)
      .setFlipX(record.direction < 0)
      .setDepth(6.8);

    const margin = 150;
    const totalSpan = bw + margin * 2;
    const parachutes: ParachuteAnim[] = record.crates.map((crate) => {
      const distFromStart = record.direction > 0 ? crate.x + margin : (bw + margin) - crate.x;
      const releaseProgress = clamp(distFromStart / totalSpan, 0.08, 0.92);
      const chute = this.add
        .image(crate.x, record.planeY + 18, TEX_CRATE_PARACHUTE)
        .setDisplaySize(48, 60)
        .setDepth(6.4)
        .setVisible(false);
      return {
        crate,
        sprite: chute,
        releaseProgress,
        durationMs: 1_850,
        startX: crate.x,
        startY: record.planeY + 18,
        landed: false
      };
    });

    this.activeAirdrop = {
      record,
      startedAt: performance.now(),
      planeDurationMs: 2_600,
      planeSprite,
      parachutes,
      lastTrailAt: 0
    };
    this.audio.playPlaneFlyby();
    this.spawnFloatingBanner(bw / 2, 152, "✈ 보급품 투하!", "#67e8f9", "20px");
  }

  private updateAirdropAnimation(time: number): void {
    const anim = this.activeAirdrop;
    if (!anim) return;
    const now = performance.now();
    const elapsed = now - anim.startedAt;
    const planeProgress = clamp(elapsed / anim.planeDurationMs, 0, 1);
    const pose = evaluateAirdropPlane(
      planeProgress,
      anim.record.direction,
      this.layout.battleWidth,
      anim.record.planeY,
      this.reducedMotion
    );
    anim.planeSprite.setPosition(pose.x, pose.y).setRotation(pose.rotation).setVisible(planeProgress < 1);

    // Subtle contrail puffs behind the cargo plane
    if (planeProgress < 1 && !this.reducedMotion && time - anim.lastTrailAt >= 55) {
      anim.lastTrailAt = time;
      const puff = this.add
        .circle(pose.x - anim.record.direction * 46, pose.y + 4, 4, 0xe2e8f0, 0.42)
        .setDepth(6.6);
      this.tweens.add({
        targets: puff,
        scale: 2.2,
        alpha: 0,
        duration: 480,
        ease: "Sine.Out",
        onComplete: () => puff.destroy()
      });
    }

    let allLanded = true;
    for (const chute of anim.parachutes) {
      if (chute.landed) continue;
      if (chute.startedAt === undefined && planeProgress >= chute.releaseProgress) {
        chute.startedAt = now;
        chute.startX = pose.x;
        chute.startY = pose.y + 16;
        chute.sprite.setPosition(chute.startX, chute.startY).setVisible(true);
      }
      if (chute.startedAt === undefined) {
        allLanded = false;
        continue;
      }
      const dropProgress = clamp((now - chute.startedAt) / chute.durationMs, 0, 1);
      const dropPose = evaluateParachuteDrop(
        dropProgress,
        chute.startX,
        chute.startY,
        chute.crate.x,
        chute.crate.y - 10,
        this.reducedMotion
      );
      chute.sprite.setPosition(dropPose.x, dropPose.y).setRotation(dropPose.rotation);
      if (dropProgress >= 1) {
        chute.landed = true;
        chute.sprite.setVisible(false);
        this.spawnLandingDust(chute.crate.x, chute.crate.y + 8);
      } else {
        allLanded = false;
      }
    }

    if (planeProgress >= 1 && allLanded) {
      this.clearAirdropAnimation();
    }
  }

  private clearAirdropAnimation(): void {
    const anim = this.activeAirdrop;
    if (!anim) return;
    this.activeAirdrop = undefined;
    anim.planeSprite.destroy();
    for (const chute of anim.parachutes) chute.sprite.destroy();
  }

  private updateCratesTick(timeMs: number): void {
    const view = this.getVisualView();
    const crates = view.supplyCrates ?? [];
    const activeIds = new Set<number>();
    const parachutingIds = new Set<number>(
      (this.activeAirdrop?.parachutes ?? []).filter((p) => !p.landed).map((p) => p.crate.id)
    );
    const tSec = timeMs / 1000;

    for (const crate of crates) {
      activeIds.add(crate.id);
      let visual = this.crateVisuals.get(crate.id);
      if (!visual) {
        const glow = this.add.circle(0, 0, 20, 0xfde047, 0.18);
        const sprite = this.add.image(0, 0, TEX_SUPPLY_CRATE).setDisplaySize(30, 30);
        const tag = this.add
          .text(0, -24, weaponLabels[crate.item], {
            fontFamily: "Inter, Pretendard, system-ui, sans-serif",
            fontSize: "10px",
            fontStyle: "bold",
            color: "#fef08a",
            backgroundColor: "#091224cc",
            padding: { x: 4, y: 1 }
          })
          .setOrigin(0.5);
        const container = this.add.container(crate.x, crate.y, [glow, sprite, tag]).setDepth(4.8);
        visual = { container, sprite, tag, glow };
        this.crateVisuals.set(crate.id, visual);
      }

      const hiddenWhileDropping = parachutingIds.has(crate.id) || this.detonatedCrateVisualIds.has(crate.id);
      const bob = this.reducedMotion ? 0 : Math.sin(tSec * 4.2 + crate.id) * 2.2;
      visual.container.setPosition(crate.x, crate.y + bob).setVisible(!hiddenWhileDropping);
      visual.glow.setScale(1 + (this.reducedMotion ? 0 : Math.sin(tSec * 3.5 + crate.id) * 0.14));
      visual.tag.setText(weaponLabels[crate.item]);
    }

    for (const [id, visual] of this.crateVisuals) {
      if (!activeIds.has(id)) {
        visual.container.destroy();
        this.crateVisuals.delete(id);
      }
    }
  }

  private updateAtmosphere(time: number, delta: number): void {
    const view = this.getVisualView();
    const bw = this.layout.battleWidth;

    this.cloudStates = stepCloudDrift(this.cloudStates, view.wind, delta, bw, this.reducedMotion);
    for (let i = 0; i < this.cloudSprites.length; i += 1) {
      const sprite = this.cloudSprites[i];
      const state = this.cloudStates[i];
      if (!sprite || !state) continue;
      const bob = this.reducedMotion ? 0 : Math.sin(time / 1000 * 0.65 + i * 1.4) * 2.2;
      sprite.setPosition(state.x, state.y + bob);
    }

    if (this.mountainImage && !this.reducedMotion) {
      const parallaxOffset = Math.sin(time / 6500) * 6 + clamp(view.wind, -12, 12) * 0.7;
      this.mountainImage.setX(bw / 2 + parallaxOffset);
    }

    const streaksGraphics = this.windStreakGraphics;
    if (!streaksGraphics) return;
    streaksGraphics.clear();
    const windStrength = clamp(Math.abs(view.wind) / MAX_WIND_SPEED, 0, 1);
    if (windStrength < 0.04 || this.reducedMotion) return;

    this.windStreaks = stepWindStreaks(this.windStreaks, view.wind, delta, bw, this.reducedMotion);
    const dir = view.wind >= 0 ? 1 : -1;
    for (const streak of this.windStreaks) {
      const alpha = streak.alpha * (0.35 + windStrength * 0.65);
      const len = streak.length * (0.55 + windStrength * 0.85);
      streaksGraphics.lineStyle(1.6, 0xe0f2fe, alpha);
      streaksGraphics.lineBetween(streak.x, streak.y, streak.x + dir * len, streak.y);
    }
  }

  private drawTerrain(view: TankBattlePublicView): void {
    const columns = resolveTerrainColumns(view.terrain, view.terrainColumns, view.worldHeight);
    if (columns.length === 0) return;

    const signature = columns.map((col) => col.map(([t, b]) => `${Math.round(t)}-${Math.round(b)}`).join("|")).join(",");
    if (signature === this.lastTerrainSignature) return;
    this.lastTerrainSignature = signature;

    if (this.initialTerrain.length !== view.terrain.length) {
      this.initialTerrain = [...view.terrain];
    }

    const width = this.layout.battleWidth;
    const height = this.layout.battleHeight;
    const step = view.terrainStep;

    if (this.terrainCanvasTexture) {
      const ctx = this.terrainCanvasTexture.getContext();
      ctx.clearRect(0, 0, width, height);

      // 1. Dark shadowy backwall inside enclosed underground caverns (between upper & lower spans)
      ctx.save();
      for (let i = 0; i < columns.length - 1; i += 1) {
        const col = columns[i]!;
        if (col.length < 2) continue;
        const x = i * step;
        for (let k = 0; k < col.length - 1; k += 1) {
          const ceiling = col[k]![1];
          const floor = col[k + 1]![0];
          if (floor - ceiling < 4) continue;
          ctx.fillStyle = "rgba(13, 18, 34, 0.78)";
          ctx.fillRect(x - 1, ceiling - 2, step + 2, floor - ceiling + 4);
          // Subtle stratified rock shadow lines inside cave backwall
          if (i % 3 === 0) {
            ctx.fillStyle = "rgba(42, 48, 72, 0.25)";
            ctx.fillRect(x, ceiling + (floor - ceiling) * 0.35, step, 3);
            ctx.fillRect(x, ceiling + (floor - ceiling) * 0.72, step, 2);
          }
        }
      }
      ctx.restore();

      // 2. Build smooth multi-span solid clip region across adjacent columns
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < columns.length - 1; i += 1) {
        const colA = columns[i]!;
        const colB = columns[i + 1]!;
        const x0 = i * step;
        const x1 = (i + 1) * step;

        for (const [topA, botA] of colA) {
          // Find overlapping span in right neighbor for smooth diagonal slopes
          const matchB = colB.find(([topB, botB]) => Math.min(botA, botB) - Math.max(topA, topB) > -18);
          if (matchB) {
            ctx.moveTo(x0, topA);
            ctx.lineTo(x1, matchB[0]);
            ctx.lineTo(x1, matchB[1]);
            ctx.lineTo(x0, botA);
            ctx.closePath();
          } else {
            // Smooth rounded rocky nose tapering into the drop-off instead of a blunt vertical slab
            const midY = (topA + botA) * 0.5;
            ctx.moveTo(x0, topA);
            ctx.quadraticCurveTo(x0 + step * 0.82, topA + (botA - topA) * 0.18, x0 + step * 0.85, midY);
            ctx.quadraticCurveTo(x0 + step * 0.78, botA - (botA - topA) * 0.16, x0, botA);
            ctx.closePath();
          }
        }
        // Also draw smooth rounded rocky nose for any span starting fresh on the right side of a gap
        for (const [topB, botB] of colB) {
          const matchA = colA.find(([topA, botA]) => Math.min(botA, botB) - Math.max(topA, topB) > -18);
          if (!matchA) {
            const midY = (topB + botB) * 0.5;
            ctx.moveTo(x1, topB);
            ctx.quadraticCurveTo(x1 - step * 0.82, topB + (botB - topB) * 0.18, x1 - step * 0.85, midY);
            ctx.quadraticCurveTo(x1 - step * 0.78, botB - (botB - topB) * 0.16, x1, botB);
            ctx.closePath();
          }
        }
      }
      ctx.clip();

      const tileSource = this.textures.exists(TEX_TERRAIN_TILE)
        ? (this.textures.get(TEX_TERRAIN_TILE).getSourceImage() as CanvasImageSource)
        : null;
      if (tileSource) {
        const pattern = ctx.createPattern(tileSource, "repeat");
        if (pattern) {
          ctx.fillStyle = pattern;
          ctx.fillRect(0, 0, width, height);
        }
      } else {
        ctx.fillStyle = "#5c3e2b";
        ctx.fillRect(0, 0, width, height);
      }

      // Depth darkening toward lower strata
      const depthGrad = ctx.createLinearGradient(0, height * 0.36, 0, height);
      depthGrad.addColorStop(0, "rgba(18, 12, 10, 0)");
      depthGrad.addColorStop(0.68, "rgba(18, 12, 18, 0.25)");
      depthGrad.addColorStop(1, "rgba(8, 10, 22, 0.58)");
      ctx.fillStyle = depthGrad;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();

      // 3. Draw crisp ink rims on top surfaces, cavern floors, cliff walls, and cave ceilings
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 0; i < columns.length - 1; i += 1) {
        const colA = columns[i]!;
        const colB = columns[i + 1]!;
        const x0 = i * step;
        const x1 = (i + 1) * step;

        for (let spanIdx = 0; spanIdx < colA.length; spanIdx += 1) {
          const [topA, botA] = colA[spanIdx]!;
          const matchB = colB.find(([topB, botB]) => Math.min(botA, botB) - Math.max(topA, topB) > -18);
          if (!matchB) {
            // Smooth curved rocky nose outline at cliff edge
            const midY = (topA + botA) * 0.5;
            ctx.strokeStyle = "#111829";
            ctx.lineWidth = 5;
            ctx.beginPath();
            ctx.moveTo(x0, topA);
            ctx.quadraticCurveTo(x0 + step * 0.82, topA + (botA - topA) * 0.18, x0 + step * 0.85, midY);
            ctx.quadraticCurveTo(x0 + step * 0.78, botA - (botA - topA) * 0.16, x0, botA);
            ctx.stroke();
            continue;
          }

          const [topB, botB] = matchB;
          const isTopCrust = spanIdx === 0;
          const base0 = this.initialTerrain[i] ?? topA;
          const base1 = this.initialTerrain[i + 1] ?? topB;
          const scorched = !isTopCrust || topA - base0 > 4 || topB - base1 > 4;

          // Top surface ink outline + grass / rock rim
          ctx.strokeStyle = "#111829";
          ctx.lineWidth = scorched ? 8 : 11;
          ctx.beginPath();
          ctx.moveTo(x0, topA + 1.5);
          ctx.lineTo(x1, topB + 1.5);
          ctx.stroke();

          ctx.strokeStyle = !isTopCrust ? "#64748b" : scorched ? "#3d2a25" : "#65a30d";
          ctx.lineWidth = !isTopCrust ? 5 : scorched ? 5.5 : 7.5;
          ctx.beginPath();
          ctx.moveTo(x0, topA + 0.5);
          ctx.lineTo(x1, topB + 0.5);
          ctx.stroke();

          ctx.strokeStyle = !isTopCrust ? "#cbd5e1" : scorched ? "#7c4a32" : "#bef264";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(x0, topA - 1.5);
          ctx.lineTo(x1, topB - 1.5);
          ctx.stroke();

          // Grass tufts on undisturbed top surface
          if (isTopCrust && !scorched && i % 9 === 3) {
            ctx.fillStyle = "#84cc16";
            ctx.strokeStyle = "#111829";
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(x0 - 4, topA);
            ctx.lineTo(x0 - 6, topA - 7);
            ctx.lineTo(x0 - 1, topA - 2);
            ctx.lineTo(x0 + 2, topA - 9);
            ctx.lineTo(x0 + 5, topA);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
          }

          // Underside rocky ceiling lip for overhangs, bridges, and cavern roofs
          if (botA < height - 3 || botB < height - 3) {
            ctx.strokeStyle = "#0f172a";
            ctx.lineWidth = 7;
            ctx.beginPath();
            ctx.moveTo(x0, botA);
            ctx.lineTo(x1, botB);
            ctx.stroke();

            ctx.strokeStyle = "#57534e";
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(x0, botA - 1.5);
            ctx.lineTo(x1, botB - 1.5);
            ctx.stroke();
          }
        }

        // Smooth curved rocky nose outline on left-facing cliff edges (where span starts fresh at colB)
        for (const [topB, botB] of colB) {
          const matchA = colA.find(([topA, botA]) => Math.min(botA, botB) - Math.max(topA, topB) > -18);
          if (!matchA) {
            const midY = (topB + botB) * 0.5;
            ctx.strokeStyle = "#111829";
            ctx.lineWidth = 5;
            ctx.beginPath();
            ctx.moveTo(x1, topB);
            ctx.quadraticCurveTo(x1 - step * 0.82, topB + (botB - topB) * 0.18, x1 - step * 0.85, midY);
            ctx.quadraticCurveTo(x1 - step * 0.78, botB - (botB - topB) * 0.16, x1, botB);
            ctx.stroke();
          }
        }
      }

      // 4. Subtle abyss danger glow at the bottom of empty bottomless columns (낭떠러지 표시)
      for (let i = 0; i < columns.length; i += 1) {
        const col = columns[i]!;
        const lastSpan = col[col.length - 1];
        const openAtBottom = !lastSpan || lastSpan[1] < height - 6;
        if (!openAtBottom) continue;
        const x = i * step;
        const grad = ctx.createLinearGradient(0, height - 36, 0, height);
        grad.addColorStop(0, "rgba(244, 63, 94, 0)");
        grad.addColorStop(1, "rgba(244, 63, 94, 0.34)");
        ctx.fillStyle = grad;
        ctx.fillRect(x, height - 36, step + 1, 36);
      }
      ctx.restore();

      this.terrainCanvasTexture.refresh();
      return;
    }

    // Fallback graphics renderer if CanvasTexture is unavailable
    const graphics = this.terrainFallbackGraphics;
    if (!graphics) return;
    graphics.clear();
    graphics.fillStyle(0x5a3e2c, 1);
    for (let i = 0; i < columns.length; i += 1) {
      const x = i * step;
      for (const [topY, botY] of columns[i]!) {
        graphics.fillRect(x, topY, step + 1, botY - topY);
      }
    }
  }

  private ensureTankVisual(playerId: string, seat: number, colorHex: string, initX: number, initY: number): TankVisual {
    const existing = this.tankVisuals.get(playerId);
    if (existing) return existing;

    const colorNum = Phaser.Display.Color.HexStringToColor(colorHex).color;
    const aura = this.add.circle(initX, initY, 38, colorNum, 0).setDepth(3.5);
    const barrel = this.add
      .sprite(initX, initY, TEX_WEAPONS, BARREL_FRAME_INDEX)
      .setOrigin(BARREL_PIVOT_ORIGIN_X, 0.5)
      .setScale(BARREL_SPRITE_SCALE)
      .setDepth(4.0);
    const hull = this.add
      .sprite(initX, initY, TEX_TANKS, seat % 2 === 0 ? 0 : 4)
      .setOrigin(0.5, TANK_GROUND_ORIGIN_Y)
      .setScale(TANK_SPRITE_SCALE)
      .setDepth(4.2);

    const visual: TankVisual = { aura, barrel, hull, displayX: initX, displayY: initY };
    this.tankVisuals.set(playerId, visual);
    return visual;
  }

  private updateTanksTick(timeMs: number, deltaMs: number): void {
    const overlay = this.tankOverlayGraphics;
    if (!overlay) return;
    overlay.clear();

    const client = this.getClient();
    const publicView = this.getVisualView();
    const activeIds = new Set<string>();
    const timeSec = timeMs / 1000;
    const chargeRatio = this.chargeStartedAt === undefined ? 0 : clamp((this.power - 10) / 90, 0, 1);
    const lerpAlpha = this.reducedMotion ? 1 : clamp(deltaMs / 55, 0.18, 0.65);

    for (const tank of publicView.players) {
      activeIds.add(tank.playerId);
      const alive = tank.health > 0;
      const facing = tankFacing(tank);
      const isMe = tank.playerId === client.playerId;
      const isActiveTurn = publicView.roomPhase === "active" && publicView.currentPlayerId === tank.playerId && !publicView.result;
      const isCharging = isMe && this.chargeStartedAt !== undefined;

      const fireStarted = this.tankFireTimes.get(tank.playerId);
      const fireElapsedMs = fireStarted !== undefined ? timeMs - fireStarted : Number.POSITIVE_INFINITY;
      const firingRemainingMs = Math.max(0, FIRE_POSE_MS - fireElapsedMs);

      const hitStarted = this.tankHitTimes.get(tank.playerId);
      const hitElapsedMs = hitStarted !== undefined ? timeMs - hitStarted : Number.POSITIVE_INFINITY;
      const hitRemainingMs = Math.max(0, HIT_POSE_MS - hitElapsedMs);

      const moveAt = this.tankMoveTimes.get(tank.playerId);
      const isMoving = (moveAt !== undefined && timeMs - moveAt < 220) || (isMe && this.currentMoveDirection() !== 0 && this.canAim());

      const state = resolveTankAnimState({
        alive,
        isMyTurn: isActiveTurn,
        isCharging,
        isMoving,
        firingRemainingMs,
        hitRemainingMs
      });

      const stateElapsedSec = state === "hit"
        ? Math.max(0, hitElapsedMs / 1000)
        : state === "fire"
          ? Math.max(0, fireElapsedMs / 1000)
          : 0;

      const pose = evaluateTankPose(state, timeSec, isCharging ? chargeRatio : 0, {
        seat: tank.seat,
        stateElapsedSec,
        reducedMotion: this.reducedMotion
      });

      const visual = this.ensureTankVisual(tank.playerId, tank.seat, tank.color, tank.x, tank.y);
      // Smoothly interpolate horizontal/vertical movement & falling drops
      const distSq = (tank.x - visual.displayX) ** 2 + (tank.y - visual.displayY) ** 2;
      if (distSq > 260 * 260) {
        visual.displayX = tank.x;
        visual.displayY = tank.y;
      } else {
        visual.displayX += (tank.x - visual.displayX) * lerpAlpha;
        visual.displayY += (tank.y - visual.displayY) * (tank.y > visual.displayY + 12 ? clamp(deltaMs / 120, 0.14, 0.45) : lerpAlpha);
      }

      const offscreenAbyss = visual.displayY > this.layout.battleHeight + 18;
      const anchorX = visual.displayX + pose.offsetX * facing;
      const anchorY = visual.displayY + 11 + pose.offsetY;

      visual.hull
        .setPosition(anchorX, anchorY)
        .setFrame(pose.frameIndex)
        .setFlipX(facing < 0)
        .setScale(TANK_SPRITE_SCALE * pose.scaleX, TANK_SPRITE_SCALE * pose.scaleY)
        .setRotation(pose.rotation * facing)
        .setVisible(!offscreenAbyss);

      const displayedShot = this.shotAnimation?.shot ?? publicView.lastShot;
      const barrelAngle = displayedShot?.shooterPlayerId === tank.playerId && this.shotAnimation
        ? displayedShot.angle
        : isMe ? this.angle : (displayedShot?.shooterPlayerId === tank.playerId ? displayedShot.angle : 45);
      const radians = (barrelAngle * Math.PI) / 180;
      const mantletX = anchorX + facing * 13;
      const mantletY = anchorY - 35;
      const recoilX = -facing * Math.cos(radians) * pose.barrelRecoilPx;
      const recoilY = Math.sin(radians) * pose.barrelRecoilPx;

      visual.barrel
        .setPosition(mantletX + recoilX, mantletY + recoilY)
        .setVisible(alive && !offscreenAbyss)
        .setFlipY(facing < 0)
        .setRotation(facing > 0 ? -radians : Math.PI + radians)
        .setScale(BARREL_SPRITE_SCALE * (1 - pose.barrelRecoilPx * 0.008), BARREL_SPRITE_SCALE);

      if (pose.glowIntensity > 0.02 && alive && !offscreenAbyss) {
        const auraColor = state === "charge" ? 0xfbbf24 : state === "fire" ? 0xfef08a : Phaser.Display.Color.HexStringToColor(tank.color).color;
        visual.aura
          .setPosition(anchorX, anchorY - 24)
          .setFillStyle(auraColor, pose.glowIntensity * (state === "charge" ? 0.36 : 0.2))
          .setScale(1 + pose.glowIntensity * 0.35)
          .setVisible(true);
      } else {
        visual.aura.setVisible(false);
      }

      if (offscreenAbyss) continue;

      const healthWidth = 74;
      const healthY = visual.displayY - 72;
      const hpRatio = clamp(tank.health / Math.max(1, tank.maxHealth), 0, 1);
      overlay.fillStyle(0x0b1220, 0.92).fillRoundedRect(visual.displayX - healthWidth / 2 - 2, healthY - 2, healthWidth + 4, 13, 5);
      overlay.lineStyle(1.5, 0x94a3b8, 0.65).strokeRoundedRect(visual.displayX - healthWidth / 2 - 2, healthY - 2, healthWidth + 4, 13, 5);
      if (hpRatio > 0) {
        const healthColor = tank.health > 55 ? 0x4ade80 : tank.health > 25 ? 0xfbbf24 : 0xfb7185;
        overlay.fillStyle(healthColor, 1).fillRoundedRect(visual.displayX - healthWidth / 2, healthY, Math.max(4, healthWidth * hpRatio), 9, 3.5);
        overlay.fillStyle(0xffffff, 0.32).fillRoundedRect(visual.displayX - healthWidth / 2 + 1, healthY + 1, Math.max(2, healthWidth * hpRatio - 2), 3, 2);
      }

      if (isActiveTurn && alive) {
        const chevronBob = this.reducedMotion ? 0 : Math.sin(timeSec * 6.5) * 3.5;
        const cy = healthY - 12 + chevronBob;
        overlay.fillStyle(0xfde047, 1).fillTriangle(visual.displayX, cy + 7, visual.displayX - 7, cy - 3, visual.displayX + 7, cy - 3);
        overlay.lineStyle(1.5, 0x0f172a, 1).strokeTriangle(visual.displayX, cy + 7, visual.displayX - 7, cy - 3, visual.displayX + 7, cy - 3);
      }
    }

    for (const [id, visual] of this.tankVisuals) {
      if (!activeIds.has(id)) {
        visual.hull.setVisible(false);
        visual.barrel.setVisible(false);
        visual.aura.setVisible(false);
      }
    }
  }

  private emitDamagedTankSmoke(timeMs: number): void {
    if (this.reducedMotion || (typeof document !== "undefined" && document.hidden)) return;
    if (timeMs - this.lastSmokeEmitAt < 260) return;
    this.lastSmokeEmitAt = timeMs;

    const view = this.getVisualView();
    for (const tank of view.players) {
      if (tank.y > this.layout.battleHeight) continue;
      const wrecked = tank.health <= 0;
      const damaged = tank.health > 0 && tank.health <= 45;
      if (!wrecked && !damaged) continue;
      const puff = this.add
        .circle(
          tank.x + (Math.random() * 14 - 7),
          tank.y - 28,
          wrecked ? 6 + Math.random() * 4 : 4 + Math.random() * 2.5,
          wrecked ? 0x334155 : 0x94a3b8,
          wrecked ? 0.65 : 0.42
        )
        .setDepth(4.5);
      this.tweens.add({
        targets: puff,
        x: puff.x + view.wind * 1.8 + (Math.random() * 10 - 5),
        y: puff.y - (wrecked ? 36 : 24),
        scale: wrecked ? 2.1 : 1.6,
        alpha: 0,
        duration: wrecked ? 850 : 620,
        ease: "Sine.Out",
        onComplete: () => puff.destroy()
      });
    }
  }

  private spawnMuzzleFlash(shot: LastShot, view: TankBattlePublicView): void {
    const shooter = view.players.find((p) => p.playerId === shot.shooterPlayerId);
    if (!shooter) return;
    const facing = tankFacing(shooter);
    const radians = (shot.angle * Math.PI) / 180;
    const tipX = shooter.x + facing * (13 + Math.cos(radians) * 44);
    const tipY = shooter.y - 24 - Math.sin(radians) * 44;

    const flash = this.add
      .sprite(tipX, tipY, TEX_EXPLOSION, 0)
      .setScale(0.45)
      .setDepth(6.5)
      .setRotation(Math.random() * Math.PI);
    this.tweens.add({
      targets: flash,
      scale: 0.78,
      alpha: 0,
      duration: 180,
      ease: "Quad.Out",
      onComplete: () => flash.destroy()
    });
  }

  private spawnLandingDust(x: number, y: number): void {
    if (this.reducedMotion) return;
    for (let i = 0; i < 6; i += 1) {
      const puff = this.add
        .circle(x + (Math.random() * 18 - 9), y, 3.5 + Math.random() * 2, 0xd6d3d1, 0.58)
        .setDepth(5.2);
      this.tweens.add({
        targets: puff,
        x: puff.x + (Math.random() * 24 - 12),
        y: puff.y - 10 - Math.random() * 8,
        scale: 1.8,
        alpha: 0,
        duration: 360,
        ease: "Sine.Out",
        onComplete: () => puff.destroy()
      });
    }
  }

  private spawnFloatingBanner(x: number, y: number, label: string, color: string, fontSize = "19px"): void {
    const text = this.add.text(x, y, label, {
      fontFamily: "Inter, Pretendard, system-ui, sans-serif",
      fontSize,
      fontStyle: "bold",
      color,
      stroke: "#091224",
      strokeThickness: 5
    }).setOrigin(0.5).setDepth(13.5);
    this.tweens.add({
      targets: text,
      y: text.y - 38,
      alpha: 0,
      duration: 1_250,
      ease: "Cubic.Out",
      onComplete: () => text.destroy()
    });
  }

  private renderStatus(): void {
    const client = this.getClient();
    const view = this.getVisualView();
    const myTurn = view.currentPlayerId === client.playerId;
    const estimatedServerTime = client.serverTime + (performance.now() - client.receivedAt);
    const remainingMs = view.turnDeadline ? Math.max(0, view.turnDeadline - estimatedServerTime) : undefined;
    const seconds = remainingMs !== undefined ? Math.max(0, Math.ceil(remainingMs / 1000)) : undefined;

    if (this.shotAnimation) {
      const shot = this.shotAnimation.shot;
      if (this.shotAnimation.impactStartedAt !== undefined) {
        this.statusText?.setText("폭발 충격과 지형 붕괴가 가라앉는 중");
      } else if (shot.item === "grenade") {
        this.statusText?.setText(`수류탄 투척 중 · ${shot.fuseSeconds ?? GRENADE_FUSE_DEFAULT}초 시한`);
      } else if (shot.item === "scatter") {
        this.statusText?.setText(this.shotAnimation.splitTriggered ? "산탄 5발 분리 폭격!" : "산탄 미사일 비행 중");
      } else {
        this.statusText?.setText("포탄 비행 중");
      }
    } else if (view.result) {
      this.statusText?.setText(view.result === "draw" ? "동시 격파 — 무승부" : view.winnerPlayerId === client.playerId ? "승리!" : "패배");
    } else if (view.roomPhase !== "active") {
      this.statusText?.setText("상대 플레이어를 기다리는 중");
    } else if (view.turnPhase === "resolving") {
      this.statusText?.setText("포탄 비행 중 · 충돌 결과 계산 완료");
    } else if (myTurn) {
      this.statusText?.setText(`내 턴 · ←→ 이동 · 발사 버튼 길게 누르기${seconds === undefined ? "" : ` · ${seconds}초`}`);
    } else {
      const opponent = view.players.find((player) => player.playerId === view.currentPlayerId);
      this.statusText?.setText(`${opponent?.displayName ?? "상대"}의 턴${seconds === undefined ? "" : ` · ${seconds}초`}`);
    }

    const windArrow = view.wind > 0 ? "→" : view.wind < 0 ? "←" : "·";
    this.windText?.setText(`바람 ${windArrow} ${Math.abs(view.wind).toFixed(1)} / ${MAX_WIND_SPEED}`);
    this.renderWindIndicator(view.wind);
    this.renderTurnTimerBar(remainingMs, view.turnPhase === "aiming" && view.roomPhase === "active" && !view.result);
    this.gravityText?.setText(`중력 ${view.gravity.toFixed(1)}  ·  턴 ${view.turnNumber}`);
    view.players.slice(0, 2).forEach((player, index) => {
      this.playerTexts[index]?.setText(`${player.displayName}  HP ${player.health}/${player.maxHealth}`)
        .setColor(player.color);
    });
  }

  private renderTurnTimerBar(remainingMs: number | undefined, active: boolean): void {
    const g = this.turnTimerGraphics;
    if (!g) return;
    g.clear();
    if (!active || remainingMs === undefined) return;

    const barW = 214;
    const barH = 7;
    const x = this.layout.hudCenterX - barW / 2;
    const y = 84;
    const ratio = clamp(remainingMs / TURN_MS, 0, 1);
    const barColor = ratio > 0.35 ? 0x38bdf8 : ratio > 0.16 ? 0xfbbf24 : 0xfb7185;
    g.fillStyle(0x0f172a, 0.9).fillRoundedRect(x, y, barW, barH, 3.5);
    if (ratio > 0) {
      g.fillStyle(barColor, 1).fillRoundedRect(x, y, Math.max(4, barW * ratio), barH, 3.5);
    }
  }

  private renderPowerAndPreview(): void {
    this.angleText?.setText(`각도\n${Math.round(this.angle)}°`);
    this.powerText?.setText(`현재\n${Math.round(this.power)}`);
    if (this.fireButton) {
      const weaponName = this.selectedItem === "grenade"
        ? `수류탄(${this.grenadeFuse}초)`
        : weaponLabels[this.selectedItem];
      this.fireButton.label.setText(
        this.chargeStartedAt === undefined
          ? `${weaponName} 발사`
          : `손을 떼서 발사  ${Math.round(this.power)}`
      );
    }
    this.renderPowerGauge();
    this.drawPreview();
  }

  private renderWindIndicator(wind: number): void {
    const graphics = this.windGraphics;
    if (!graphics) return;
    const centerX = this.layout.hudCenterX;
    const y = 46;
    const maxLength = 88;
    const normalized = clamp(Math.abs(wind) / MAX_WIND_SPEED, 0, 1);
    const direction = wind < 0 ? -1 : wind > 0 ? 1 : 0;
    const endX = centerX + direction * maxLength * normalized;

    graphics.clear();
    graphics.lineStyle(2, 0x6083ac, 0.85).lineBetween(centerX - maxLength, y, centerX + maxLength, y);
    graphics.lineStyle(2, 0xc7d7f4, 0.9).lineBetween(centerX, y - 7, centerX, y + 7);
    graphics.fillStyle(0xdbeafe, 1).fillCircle(centerX, y, 3);
    if (direction === 0 || normalized === 0) return;

    const color = direction > 0 ? 0x67e8f9 : 0x93c5fd;
    const arrowLength = maxLength * normalized;
    const headLength = clamp(arrowLength * 0.35, 2, 12);
    const headHeight = clamp(arrowLength * 0.22, 2, 8);
    graphics.lineStyle(3 + normalized * 3, color, 1).lineBetween(centerX, y, endX, y);
    graphics.fillStyle(color, 1);
    graphics.beginPath();
    graphics.moveTo(endX, y);
    graphics.lineTo(endX - direction * headLength, y - headHeight);
    graphics.lineTo(endX - direction * headLength, y + headHeight);
    graphics.closePath();
    graphics.fillPath();
  }

  private renderPowerGauge(): void {
    const graphics = this.powerGaugeGraphics;
    if (!graphics) return;
    const { gaugeX, gaugeY, gaugeWidth, gaugeHeight, markerLabelY } = this.layout.power;
    const currentPower = clamp(this.power, 10, 100);
    const currentWidth = gaugeWidth * ((currentPower - 10) / 90);

    graphics.clear();
    graphics.fillStyle(0x030a14, 1).fillRoundedRect(
      gaugeX,
      gaugeY,
      gaugeWidth,
      gaugeHeight,
      gaugeHeight / 2
    );
    graphics.lineStyle(2, 0x7dd3fc, 0.9).strokeRoundedRect(
      gaugeX,
      gaugeY,
      gaugeWidth,
      gaugeHeight,
      gaugeHeight / 2
    );
    if (currentWidth > 0) {
      graphics.fillStyle(this.chargeStartedAt === undefined ? 0x22d3ee : 0xfbbf24, 1).fillRoundedRect(
        gaugeX + 3,
        gaugeY + 3,
        Math.max(6, currentWidth - 6),
        gaugeHeight - 6,
        (gaugeHeight - 6) / 2
      );
    }

    if (this.lastOwnShotPower === undefined) {
      this.lastPowerText?.setVisible(false);
      return;
    }
    const previousPower = clamp(this.lastOwnShotPower, 10, 100);
    const markerX = gaugeX + gaugeWidth * ((previousPower - 10) / 90);
    graphics.lineStyle(3, 0xfde047, 1).lineBetween(markerX, gaugeY - 5, markerX, gaugeY + gaugeHeight + 3);
    graphics.fillStyle(0xfde047, 1).fillTriangle(markerX, gaugeY - 1, markerX - 5, gaugeY - 8, markerX + 5, gaugeY - 8);
    this.lastPowerText
      ?.setText(`이전 발사 ${Math.round(previousPower)}`)
      .setPosition(clamp(markerX, gaugeX + 42, gaugeX + gaugeWidth - 42), markerLabelY)
      .setVisible(true);
  }

  private drawPreview(): void {
    const graphics = this.previewGraphics;
    if (!graphics) return;
    graphics.clear();
    const client = this.getClient();
    const view = this.getVisualView();
    const tank = view.players.find((player) => player.playerId === client.playerId);
    if (!tank || !this.canAim()) return;
    const facing = tankFacing(tank);
    const radians = (this.angle * Math.PI) / 180;
    const startX = tank.x + facing * 19;
    const startY = tank.y - 20;

    if (this.selectedItem !== "scope") {
      const lineColor = this.selectedItem === "grenade" ? 0xa3e635 : this.selectedItem === "scatter" ? 0x38bdf8 : 0xfef3c7;
      graphics.lineStyle(3, lineColor, 0.65);
      graphics.beginPath();
      graphics.moveTo(startX, startY);
      graphics.lineTo(tank.x + facing * Math.cos(radians) * 78, startY - Math.sin(radians) * 78);
      graphics.strokePath();
      if (this.selectedItem === "scatter") {
        // Subtle 5-way fan indicator near muzzle tip
        for (const degOffset of [-10, -5, 5, 10]) {
          const r2 = ((this.angle + degOffset) * Math.PI) / 180;
          graphics.lineStyle(1.5, 0xfb923c, 0.45);
          graphics.lineBetween(
            tank.x + facing * Math.cos(r2) * 44,
            startY - Math.sin(r2) * 44,
            tank.x + facing * Math.cos(r2) * 66,
            startY - Math.sin(r2) * 66
          );
        }
      }
      return;
    }

    const prediction = simulateTrajectory({
      start: { x: startX, y: startY },
      facing,
      angle: this.angle,
      power: this.power,
      gravity: view.gravity,
      wind: view.wind,
      terrain: view.terrain,
      ...(view.terrainColumns ? { terrainColumns: view.terrainColumns } : {}),
      ...(view.supplyCrates ? { crates: view.supplyCrates } : {}),
      tanks: view.players,
      shooterPlayerId: client.playerId,
      worldWidth: view.worldWidth,
      worldHeight: view.worldHeight,
      terrainStep: view.terrainStep
    });
    graphics.fillStyle(0x67e8f9, 0.88);
    prediction.trajectory.forEach((point, index) => {
      if (index % 3 === 0) graphics.fillCircle(point.x, point.y, index % 9 === 0 ? 3.5 : 2.2);
    });
    if (prediction.impact) {
      graphics.lineStyle(2.5, 0xfde047, 0.95).strokeCircle(prediction.impact.x, prediction.impact.y, 10);
      graphics.lineStyle(1.5, 0xfde047, 0.7).lineBetween(prediction.impact.x - 15, prediction.impact.y, prediction.impact.x + 15, prediction.impact.y);
      graphics.lineStyle(1.5, 0xfde047, 0.7).lineBetween(prediction.impact.x, prediction.impact.y - 15, prediction.impact.x, prediction.impact.y + 15);
    }
  }

  private renderItems(): void {
    const items = this.getClient().privateView.items ?? { megaBlast: 0, warhead: 0, scope: 0, grenade: 0, scatter: 0 };
    for (const [item, button] of this.weaponButtons) {
      if (item === "none") {
        button.label.setText(`${weaponLabels[item]}\n∞`);
      } else if (item === "grenade") {
        button.label.setText(`${weaponLabels[item]} ${this.grenadeFuse}s\n×${items.grenade ?? 0}`);
      } else {
        button.label.setText(`${weaponLabels[item]}\n×${items[item] ?? 0}`);
      }
    }
  }

  private refreshButtonStyles(): void {
    const enabled = this.canAim();
    const items = this.getClient().privateView.items ?? { megaBlast: 0, warhead: 0, scope: 0, grenade: 0, scatter: 0 };

    for (const button of this.moveButtons) {
      button.container.setAlpha(enabled ? 1 : 0.65);
      button.background.setFillStyle(enabled ? 0x0d9488 : 0x173b5c, 1);
      button.background.setStrokeStyle(2, enabled ? 0x5eead4 : 0x4d83a6, 1);
      button.label.setColor(enabled ? "#ffffff" : "#9fc8de");
    }
    for (const button of this.angleButtons) {
      button.container.setAlpha(enabled ? 1 : 0.65);
      button.background.setFillStyle(enabled ? 0x075fc7 : 0x173b5c, 1);
      button.background.setStrokeStyle(2, enabled ? 0x67e8f9 : 0x4d83a6, 1);
      button.label.setColor(enabled ? "#ffffff" : "#9fc8de");
    }
    for (const [item, button] of this.weaponButtons) {
      const available = enabled && (item === "none" || (items[item] ?? 0) > 0);
      const selected = this.selectedItem === item;
      button.container.setAlpha(available ? 1 : 0.38);
      button.background.setFillStyle(selected ? 0x0f766e : available ? 0x244b78 : 0x203250, 1);
      button.background.setStrokeStyle(2, selected ? 0xfde047 : 0x5475a3, 0.95);
    }

    // Show grenade 1~5s fuse selector bar when grenade is selected on your turn
    const showFuse = enabled && this.selectedItem === "grenade";
    this.fuseContainer?.setVisible(showFuse);
    for (const [sec, button] of this.fuseButtons) {
      const isSelected = sec === this.grenadeFuse;
      button.background.setFillStyle(isSelected ? 0xd97706 : 0x1e293b, 1);
      button.background.setStrokeStyle(2, isSelected ? 0xfef08a : 0x64748b, 0.95);
      button.label.setColor(isSelected ? "#ffffff" : "#cbd5e1");
    }

    if (this.muteButton) {
      const muted = this.audio.isMuted();
      this.muteButton.label.setText(this.muteButtonLabel());
      this.muteButton.background.setFillStyle(muted ? 0x3b1d2e : 0x153458, 1);
      this.muteButton.background.setStrokeStyle(2, muted ? 0xfb7185 : 0x67e8f9, 0.92);
      this.muteButton.label.setColor(muted ? "#fecdd3" : "#e0f2fe");
    }
    if (this.fireButton) {
      this.fireButton.container.setAlpha(enabled ? 1 : 0.72);
      this.fireButton.background.setFillStyle(
        enabled ? this.chargeStartedAt === undefined ? 0xdc3e24 : 0xf59e0b : 0x5f291f,
        1
      );
      this.fireButton.background.setStrokeStyle(3, enabled ? 0xffd39c : 0xb8674e, 1);
      this.fireButton.label.setColor(enabled ? "#ffffff" : "#d7aa9e");
    }
  }

  private updateShotAnimation(time: number): void {
    const animation = this.shotAnimation;
    if (!animation) return;
    const shot = animation.shot;

    if (shot.item === "grenade") {
      this.updateGrenadeShotAnimation(time, animation);
      return;
    }
    if (shot.item === "scatter" && shot.subShots && shot.subShots.length > 0) {
      this.updateScatterShotAnimation(time, animation);
      return;
    }

    const maxCrateDelay = (shot.crateExplosions ?? []).reduce((max, e) => Math.max(max, e.delayMs), 0);
    const { flightProgress, impactStartedAt } = shotPlaybackFrame(
      time, animation.startedAt, Math.max(900, shot.replayDurationMs - maxCrateDelay), Boolean(shot.impact), animation.impactStartedAt
    );
    const point = pointAlongPath(shot.trajectory, flightProgress);

    if (point && flightProgress < 1 && this.projectileSprite) {
      const nextPoint = pointAlongPath(shot.trajectory, Math.min(1, flightProgress + 0.02)) ?? point;
      const dx = nextPoint.x - point.x;
      const dy = nextPoint.y - point.y;
      const angleRad = Math.hypot(dx, dy) > 0.01 ? Math.atan2(dy, dx) : 0;
      const frame = PROJECTILE_FRAME_BY_ITEM[shot.item];
      this.projectileSprite
        .setFrame(frame)
        .setPosition(point.x, point.y)
        .setRotation(angleRad)
        .setScale(shot.item === "megaBlast" ? 0.56 : 0.48)
        .setVisible(true);

      if (time - animation.lastTrailAt >= (this.reducedMotion ? 75 : 28)) {
        animation.lastTrailAt = time;
        this.spawnProjectileTrail(point.x, point.y, shot.item);
      }
    } else {
      this.projectileSprite?.setVisible(false);
    }

    if (impactStartedAt !== undefined && animation.impactStartedAt === undefined) {
      animation.impactStartedAt = impactStartedAt;
      this.audio.stopFlight();
      if (shot.impact) {
        this.playExplosionAt(shot.impact.x, shot.impact.y, shot.explosionRadius, Boolean(shot.directHitPlayerId), shot.directHitPlayerId);
      }
      this.triggerCrateExplosions(animation);
      this.renderStatus();
    }

    const impactDur = shot.impact ? IMPACT_EFFECT_MS + maxCrateDelay : 0;
    if (animation.impactStartedAt !== undefined && time - animation.impactStartedAt >= impactDur) {
      this.completeShotAnimation(time, animation);
    }
  }

  private updateGrenadeShotAnimation(time: number, animation: ShotAnimation): void {
    const shot = animation.shot;
    const fuseMs = Math.max(400, shot.fuseDurationMs ?? (shot.fuseSeconds ?? GRENADE_FUSE_DEFAULT) * 1000);
    const elapsedMs = Math.max(0, time - animation.startedAt);
    const finishedFlight = elapsedMs >= fuseMs;

    if (!finishedFlight && this.extraProjectileImage) {
      const pt = pointAtTimeMs(shot.trajectory, elapsedMs);
      if (pt) {
        const prevPt = pointAtTimeMs(shot.trajectory, Math.max(0, elapsedMs - 32)) ?? pt;
        const speed = Math.hypot(pt.x - prevPt.x, pt.y - prevPt.y);
        const spinDir = pt.x >= prevPt.x ? 1 : -1;
        if (!this.reducedMotion) {
          animation.grenadeRotation += spinDir * clamp(speed * 0.022, 0, 0.34);
        }
        this.extraProjectileImage
          .setTexture(TEX_GRENADE)
          .setPosition(pt.x, pt.y)
          .setRotation(animation.grenadeRotation)
          .setScale(0.27)
          .setVisible(true);

        // Live countdown badge displayed right above the flying/bouncing grenade!
        const remainingSec = grenadeCountdownSeconds(elapsedMs, fuseMs);
        const urgent = remainingSec <= 1;
        const badgeColor = urgent ? "#fb7185" : remainingSec <= 2 ? "#fb923c" : "#fde047";
        const badgeStroke = urgent ? 0xfb7185 : remainingSec <= 2 ? 0xfb923c : 0xfde047;
        const pulse = urgent ? 1.12 + 0.14 * Math.sin(time * 0.025) : 1.0;

        this.grenadeCountdownBg
          ?.setPosition(pt.x, pt.y - 25)
          .setStrokeStyle(2.5, badgeStroke, 1)
          .setScale(pulse)
          .setVisible(true);
        this.grenadeCountdownText
          ?.setText(String(remainingSec))
          .setColor(badgeColor)
          .setPosition(pt.x, pt.y - 25)
          .setScale(pulse)
          .setVisible(true);

        // Play countdown tick SFX at each second boundary
        if (remainingSec !== animation.lastTickSecond && remainingSec > 0) {
          animation.lastTickSecond = remainingSec;
          this.audio.playGrenadeTick(urgent);
        }

        // Play metallic bounce SFX & spark glint at each recorded bounce timestamp!
        const bounces = shot.bounces ?? [];
        while (animation.nextBounceIdx < bounces.length && elapsedMs >= bounces[animation.nextBounceIdx]!.tMs) {
          const bounce = bounces[animation.nextBounceIdx]!;
          animation.nextBounceIdx += 1;
          this.audio.playGrenadeBounce(clamp(bounce.speed / 360, 0.35, 1));
          this.spawnMetallicBounceSpark(bounce.x, bounce.y);
        }

        // Subtle sizzling fuse spark trail
        if (time - animation.lastTrailAt >= (this.reducedMotion ? 90 : 48)) {
          animation.lastTrailAt = time;
          const spark = this.add.circle(pt.x + (Math.random() * 4 - 2), pt.y - 8, 2.2, urgent ? 0xfb7185 : 0xfef08a, 0.9).setDepth(7.4);
          this.tweens.add({
            targets: spark,
            y: spark.y - 10,
            alpha: 0,
            scale: 0.2,
            duration: 210,
            onComplete: () => spark.destroy()
          });
        }
      }
    } else {
      this.extraProjectileImage?.setVisible(false);
      this.grenadeCountdownBg?.setVisible(false);
      this.grenadeCountdownText?.setVisible(false);
    }

    if (finishedFlight && animation.impactStartedAt === undefined) {
      animation.impactStartedAt = time;
      this.audio.stopFlight();
      if (shot.impact) {
        this.playExplosionAt(shot.impact.x, shot.impact.y, shot.explosionRadius, false);
      }
      this.triggerCrateExplosions(animation);
      this.renderStatus();
    }

    const maxCrateDelay = (shot.crateExplosions ?? []).reduce((max, e) => Math.max(max, e.delayMs), 0);
    const impactDur = shot.impact ? IMPACT_EFFECT_MS + maxCrateDelay : 180;
    if (animation.impactStartedAt !== undefined && time - animation.impactStartedAt >= impactDur) {
      this.completeShotAnimation(time, animation);
    }
  }

  private updateScatterShotAnimation(time: number, animation: ShotAnimation): void {
    const shot = animation.shot;
    const subShots = shot.subShots ?? [];
    const splitAtMs = shot.splitAtMs ?? 650;
    // Scale simulation time cleanly to fit replayDurationMs - IMPACT_EFFECT_MS
    let simEndMs = splitAtMs + 500;
    for (const sub of subShots) {
      const lastPt = sub.trajectory[sub.trajectory.length - 1];
      if (lastPt?.tMs && lastPt.tMs > simEndMs) simEndMs = lastPt.tMs;
    }
    const flightBudgetMs = Math.max(900, shot.replayDurationMs - IMPACT_EFFECT_MS);
    const timeScale = simEndMs / flightBudgetMs;
    const simTimeMs = Math.max(0, (time - animation.startedAt) * timeScale);

    if (simTimeMs < splitAtMs && this.extraProjectileImage) {
      const pt = pointAtTimeMs(shot.trajectory, simTimeMs);
      const nextPt = pointAtTimeMs(shot.trajectory, simTimeMs + 32) ?? pt;
      if (pt) {
        const angleRad = nextPt && Math.hypot(nextPt.x - pt.x, nextPt.y - pt.y) > 0.01
          ? Math.atan2(nextPt.y - pt.y, nextPt.x - pt.x)
          : 0;
        this.extraProjectileImage
          .setTexture(TEX_SCATTER_MISSILE)
          .setPosition(pt.x, pt.y)
          .setRotation(angleRad)
          .setScale(0.46)
          .setVisible(true);
        if (time - animation.lastTrailAt >= (this.reducedMotion ? 75 : 30)) {
          animation.lastTrailAt = time;
          this.spawnProjectileTrail(pt.x, pt.y, "scatter");
        }
      }
      return;
    }

    // Trigger mid-air split into 5 mini-missiles!
    if (!animation.splitTriggered) {
      animation.splitTriggered = true;
      this.extraProjectileImage?.setVisible(false);
      this.audio.playScatterSplit();
      if (shot.splitPoint) {
        const ring = this.add
          .circle(shot.splitPoint.x, shot.splitPoint.y, 10, 0x38bdf8, 0.16)
          .setStrokeStyle(3.5, 0x67e8f9, 0.95)
          .setDepth(8.3);
        this.tweens.add({
          targets: ring,
          scale: 3.2,
          alpha: 0,
          duration: 320,
          ease: "Quad.Out",
          onComplete: () => ring.destroy()
        });
      }
      animation.subSprites = subShots.map((sub) => {
        const start = sub.trajectory[0] ?? shot.splitPoint ?? { x: 0, y: 0 };
        return this.add
          .image(start.x, start.y, TEX_SCATTER_SUBMISSILE)
          .setPosition(start.x, start.y)
          .setScale(0.32)
          .setDepth(7.3);
      });
      this.renderStatus();
    }

    let allDone = true;
    const emitTrail = time - animation.lastTrailAt >= (this.reducedMotion ? 90 : 38);
    if (emitTrail) animation.lastTrailAt = time;

    for (let idx = 0; idx < subShots.length; idx += 1) {
      const sub = subShots[idx]!;
      const sprite = animation.subSprites[idx];
      if (animation.subImpacted[idx]) continue;

      const subEndMs = sub.trajectory[sub.trajectory.length - 1]?.tMs ?? simEndMs;
      if (simTimeMs >= subEndMs) {
        animation.subImpacted[idx] = true;
        sprite?.setVisible(false);
        if (sub.impact) {
          this.playExplosionAt(sub.impact.x, sub.impact.y, sub.explosionRadius, Boolean(sub.directHitPlayerId), sub.directHitPlayerId, true);
        }
      } else {
        allDone = false;
        const pt = pointAtTimeMs(sub.trajectory, simTimeMs);
        const nextPt = pointAtTimeMs(sub.trajectory, simTimeMs + 30) ?? pt;
        if (pt && sprite) {
          const angleRad = nextPt && Math.hypot(nextPt.x - pt.x, nextPt.y - pt.y) > 0.01
            ? Math.atan2(nextPt.y - pt.y, nextPt.x - pt.x)
            : 0;
          sprite.setPosition(pt.x, pt.y).setRotation(angleRad).setVisible(true);
          if (emitTrail) {
            const smoke = this.add.circle(pt.x, pt.y, 2.5, 0xfdba74, 0.55).setDepth(6.2);
            this.tweens.add({
              targets: smoke,
              scale: 1.7,
              alpha: 0,
              duration: 240,
              onComplete: () => smoke.destroy()
            });
          }
        }
      }
    }

    const maxCrateDelay = (shot.crateExplosions ?? []).reduce((max, e) => Math.max(max, e.delayMs), 0);
    if (allDone && animation.impactStartedAt === undefined) {
      animation.impactStartedAt = time;
      this.audio.stopFlight();
      this.triggerCrateExplosions(animation);
      this.renderStatus();
    }
    if (animation.impactStartedAt !== undefined && time - animation.impactStartedAt >= IMPACT_EFFECT_MS + maxCrateDelay) {
      this.completeShotAnimation(time, animation);
    }
  }

  private triggerCrateExplosions(animation: ShotAnimation): void {
    if (animation.crateExplosionsTriggered) return;
    animation.crateExplosionsTriggered = true;
    const explosions = animation.shot.crateExplosions;
    if (!explosions || explosions.length === 0) return;

    for (const crateBlast of explosions) {
      this.time.delayedCall(crateBlast.delayMs, () => {
        if (!this.sys.isActive()) return;
        this.detonatedCrateVisualIds.add(crateBlast.crateId);
        this.crateVisuals.get(crateBlast.crateId)?.container.setVisible(false);
        this.playExplosionAt(crateBlast.x, crateBlast.y, crateBlast.explosionRadius, true);
        this.spawnFloatingBanner(crateBlast.x, crateBlast.y - 34, "💥 보급품 폭발!", "#fb923c", "20px");
      });
    }
  }

  private completeShotAnimation(time: number, animation: ShotAnimation): void {
    this.clearActiveShotVisuals();
    this.shotAnimation = undefined;
    this.stopFlightAudio();

    const latestClient = this.getClient();
    const latestShot = latestClient.publicView.lastShot;
    if (latestShot?.id === animation.shot.id && latestShot.resolved && latestShot.damage.length > 0 && !this.shownDamageShotIds.has(latestShot.id)) {
      this.presentShotDamage(latestShot, latestClient.publicView);
    }

    const nextAnimation = this.shotAnimationQueue.shift();
    if (nextAnimation) this.beginShotAnimation(nextAnimation, time);
    this.renderAll();
    this.finishPresentationIfIdle();
  }

  private spawnMetallicBounceSpark(x: number, y: number): void {
    if (this.reducedMotion) return;
    for (let i = 0; i < 6; i += 1) {
      const ang = -Math.PI * (0.15 + Math.random() * 0.7);
      const dist = 10 + Math.random() * 14;
      const glint = this.add.circle(x, y, 2.2, 0xfef08a, 0.95).setDepth(8.4);
      this.tweens.add({
        targets: glint,
        x: x + Math.cos(ang) * dist,
        y: y + Math.sin(ang) * dist,
        alpha: 0,
        scale: 0.2,
        duration: 210,
        ease: "Quad.Out",
        onComplete: () => glint.destroy()
      });
    }
  }

  private spawnProjectileTrail(x: number, y: number, item: TankItemSelection): void {
    const smoke = this.add.circle(x, y, item === "megaBlast" ? 5.5 : 4, 0xe2e8f0, 0.55).setDepth(6.2);
    this.tweens.add({
      targets: smoke,
      scale: 2.0,
      alpha: 0,
      duration: 360,
      ease: "Sine.Out",
      onComplete: () => smoke.destroy()
    });
    const sparkColor = item === "warhead" ? 0xfb7185 : item === "megaBlast" ? 0xf97316 : item === "scatter" ? 0x38bdf8 : 0xfef08a;
    const spark = this.add
      .circle(x + (Math.random() * 6 - 3), y + (Math.random() * 6 - 3), 2.5, sparkColor, 0.92)
      .setDepth(6.5);
    this.tweens.add({
      targets: spark,
      y: spark.y + 8,
      scale: 0.2,
      alpha: 0,
      duration: 240,
      ease: "Quad.Out",
      onComplete: () => spark.destroy()
    });
  }

  private updateExplosions(timeMs: number): void {
    for (let i = this.activeExplosions.length - 1; i >= 0; i -= 1) {
      const exp = this.activeExplosions[i]!;
      const elapsed = timeMs - exp.startedAt;
      if (elapsed >= exp.durationMs) {
        exp.sprite.destroy();
        this.activeExplosions.splice(i, 1);
        continue;
      }
      const frame = selectExplosionFrame(elapsed, exp.durationMs);
      exp.sprite.setFrame(frame);
    }
  }

  private playExplosionAt(
    x: number,
    y: number,
    explosionRadius: number,
    isDirectHit: boolean,
    directHitPlayerId?: string,
    isMini = false
  ): void {
    if (isDirectHit) {
      this.audio.playTankExplosion();
      if (directHitPlayerId) this.tankHitTimes.set(directHitPlayerId, this.time.now);
    } else {
      this.audio.playTerrainExplosion();
    }

    const expScale = isMini ? Math.max(0.62, explosionRadius / 34) : Math.max(1.05, explosionRadius / 32);
    const expSprite = this.add
      .sprite(x, y, TEX_EXPLOSION, 0)
      .setScale(expScale)
      .setDepth(8.5);
    this.activeExplosions.push({
      sprite: expSprite,
      startedAt: this.time.now,
      durationMs: isMini ? 390 : EXPLOSION_ANIM_MS
    });

    const ring = this.add.circle(x, y, Math.max(8, explosionRadius * 0.45), 0xfef08a, 0)
      .setStrokeStyle(isMini ? 2.5 : 4, 0xfde047, 0.9)
      .setDepth(8.2);
    this.tweens.add({
      targets: ring,
      scale: 2.0,
      alpha: 0,
      duration: isMini ? 280 : 420,
      ease: "Quad.Out",
      onComplete: () => ring.destroy()
    });

    const sparks = this.add.particles(x, y, "tank-battle-spark", {
      speed: { min: isMini ? 70 : 110, max: isMini ? 180 : 320 },
      angle: { min: 190, max: 350 },
      lifespan: { min: 220, max: isMini ? 420 : 640 },
      gravityY: 260,
      scale: { start: isMini ? 0.85 : 1.25, end: 0 },
      quantity: 0,
      emitting: false
    }).setDepth(9);
    sparks.explode(this.reducedMotion ? 6 : isMini ? 14 : 34);

    const debris = this.add.particles(x, y, "tank-battle-debris", {
      speedX: { min: isMini ? -110 : -195, max: isMini ? 110 : 195 },
      speedY: { min: isMini ? -190 : -310, max: -60 },
      lifespan: { min: 380, max: isMini ? 600 : 880 },
      gravityY: 390,
      rotate: { min: 0, max: 360 },
      scale: { min: 0.55, max: isMini ? 1.0 : 1.5 },
      quantity: 0,
      emitting: false
    }).setDepth(8);
    debris.explode(this.reducedMotion ? 4 : isMini ? 10 : 26);

    this.time.delayedCall(IMPACT_EFFECT_MS - 50, () => {
      sparks.destroy();
      debris.destroy();
    });

    if (!this.reducedMotion) {
      this.cameras.main.shake(isMini ? 170 : 330, isMini ? 0.004 : 0.007 + explosionRadius / 25_000);
    }
  }

  private presentShotDamage(shot: LastShot, view: TankBattlePublicView): void {
    this.shownDamageShotIds.add(shot.id);
    for (const entry of shot.damage) {
      if (entry.totalDamage <= 0 && !entry.fellIntoAbyss) continue;
      this.tankHitTimes.set(entry.playerId, this.time.now);
      const target = view.players.find((p) => p.playerId === entry.playerId);
      if (!target) continue;

      if (entry.fellIntoAbyss || entry.fallDamage > 0) {
        this.audio.playTankFall();
      }

      const isDirect = entry.directHitDamage > 0;
      const label = entry.fellIntoAbyss
        ? "낭떠러지 낙사!"
        : entry.fallDamage > 0 && entry.directHitDamage === 0 && entry.blastDamage === 0
          ? `추락 -${entry.fallDamage}`
          : isDirect
            ? `직격! -${entry.totalDamage}`
            : `-${entry.totalDamage}`;
      const labelY = Math.min(this.layout.battleHeight - 44, Math.max(40, target.y - 82));
      const text = this.add.text(target.x, labelY, label, {
        fontFamily: "Inter, Pretendard, system-ui, sans-serif",
        fontSize: isDirect || entry.fellIntoAbyss ? "22px" : "18px",
        fontStyle: "bold",
        color: entry.fellIntoAbyss ? "#fb7185" : isDirect ? "#fde047" : "#fb7185",
        stroke: "#091224",
        strokeThickness: 5
      }).setOrigin(0.5).setDepth(13);

      this.damageLabels.add(text);
      this.tweens.add({
        targets: text,
        y: text.y - 44,
        alpha: 0,
        duration: 1_150,
        ease: "Cubic.Out",
        onComplete: () => {
          this.damageLabels.delete(text);
          text.destroy();
          this.finishPresentationIfIdle();
        }
      });
    }
  }

  private finishPresentationIfIdle(): void {
    if (this.hasPendingPresentation) return;
    this.playMatchOutcomeSound(this.getClient());
    this.onPresentationComplete();
  }

  private playMatchOutcomeSound(client: TankBattleClient): void {
    const view = client.publicView;
    if (!view.result) return;
    const outcomeKey = `${view.result}:${view.winnerPlayerId ?? "none"}:${view.turnNumber}`;
    if (this.playedOutcomeKey === outcomeKey) return;
    this.playedOutcomeKey = outcomeKey;
    if (view.result === "win" && view.winnerPlayerId === client.playerId) {
      this.audio.playVictory();
    } else {
      this.audio.playDefeat();
    }
  }

  private createParticleTextures(): void {
    if (!this.textures.exists("tank-battle-spark")) {
      const spark = this.make.graphics({ x: 0, y: 0 });
      spark.fillStyle(0xffe082, 1).fillCircle(4, 4, 4).generateTexture("tank-battle-spark", 8, 8).destroy();
    }
    if (!this.textures.exists("tank-battle-debris")) {
      const debris = this.make.graphics({ x: 0, y: 0 });
      debris.fillStyle(0x6b4f36, 1).fillRect(0, 0, 8, 6).generateTexture("tank-battle-debris", 8, 6).destroy();
    }
  }

  private changeAngle(delta: number): void {
    if (!this.canAim()) return;
    this.angle = clamp(this.angle + delta, ANGLE_MIN, ANGLE_MAX);
    this.audio.playGearCreak(0.45);
    this.renderPowerAndPreview();
  }

  private setGrenadeFuse(seconds: number): void {
    const next = Math.round(clamp(seconds, GRENADE_FUSE_MIN, GRENADE_FUSE_MAX));
    this.grenadeFuse = next;
    this.audio.playItemSelect();
    this.renderItems();
    this.renderPowerAndPreview();
    this.refreshButtonStyles();
  }

  private currentMoveDirection(): -1 | 0 | 1 {
    let dir = this.heldMoveButtonDir;
    for (const code of this.heldMoveKeys) dir += moveDirectionForKey(code);
    return clamp(dir, -1, 1) as -1 | 0 | 1;
  }

  private updateHeldMove(time: number): void {
    const dir = this.currentMoveDirection();
    if (dir === 0) return;
    if (!this.canAim() || this.chargeStartedAt !== undefined) {
      return;
    }

    const client = this.getClient();
    const myTank = client.publicView.players.find((p) => p.playerId === client.playerId);

    // Emit gentle tread dust & engine sound while driving
    if (myTank && !this.reducedMotion && time - this.lastMoveDustAt >= 130) {
      this.lastMoveDustAt = time;
      const dust = this.add.circle(myTank.x - dir * 18, myTank.y + 8, 3.5, 0xa8a29e, 0.5).setDepth(3.8);
      this.tweens.add({
        targets: dust,
        x: dust.x - dir * 12,
        y: dust.y - 8,
        scale: 1.8,
        alpha: 0,
        duration: 280,
        onComplete: () => dust.destroy()
      });
    }
    if (time >= this.nextMoveAudioAt) {
      this.nextMoveAudioAt = time + 260;
      this.audio.playTankMove();
    }

    if (this.awaitingSnapshot || time < this.nextMoveSendAt) return;
    this.nextMoveSendAt = time + MOVE_SEND_INTERVAL_MS;
    this.awaitingSnapshot = true;
    this.awaitingKind = "move";
    this.tankMoveTimes.set(client.playerId, this.time.now);
    client.sendAction({
      type: "move",
      payload: { dx: dir * MOVE_STEP_PX }
    });
  }

  private updateHeldAngle(time: number, delta: number): void {
    if (this.heldAngleKeys.size === 0) return;
    if (!this.canAim()) {
      this.stopAngleAdjustment();
      return;
    }
    const direction = this.currentAngleKeyDirection();
    if (direction === 0) return;
    this.angleHoldStartedAt ??= time;
    const heldMs = Math.max(0, time - this.angleHoldStartedAt);
    const speed = clamp(24 + heldMs * 0.05, 24, 120);
    const previousAngle = this.angle;
    this.angle = clamp(this.angle + direction * speed * (Math.min(delta, 50) / 1_000), ANGLE_MIN, ANGLE_MAX);
    if (this.angle === previousAngle) return;

    this.renderPowerAndPreview();
    if (time >= this.nextGearCreakAt) {
      const intensity = clamp((speed - 24) / 96, 0, 1);
      this.audio.playGearCreak(intensity);
      this.nextGearCreakAt = time + 210 - intensity * 125;
    }
  }

  private handleKeyDown(event: KeyboardEvent): void {
    void this.audio.unlock();

    // Number keys 1..5 configure grenade fuse duration before firing
    const fuseNumber = fuseSecondsForKey(event.code);
    if (fuseNumber !== 0) {
      if (this.canAim()) {
        event.preventDefault();
        this.setGrenadeFuse(fuseNumber);
      }
      return;
    }

    // Cursor ← → keys move the tank during your turn
    const moveDir = moveDirectionForKey(event.code);
    if (moveDir !== 0) {
      if (this.canAim()) event.preventDefault();
      if (!this.canAim() || this.heldMoveKeys.has(event.code)) return;
      this.heldMoveKeys.add(event.code);
      this.nextMoveSendAt = 0;
      return;
    }

    // Cursor ↑ ↓ keys adjust firing angle
    const angleDir = angleDirectionForKey(event.code);
    if (angleDir === 0) return;
    if (this.canAim()) event.preventDefault();
    if (!this.canAim() || this.heldAngleKeys.has(event.code)) return;
    const previousDirection = this.currentAngleKeyDirection();
    this.heldAngleKeys.add(event.code);
    if (this.currentAngleKeyDirection() !== previousDirection) {
      this.angleHoldStartedAt = performance.now();
      this.nextGearCreakAt = 0;
    }
  }

  private handleKeyUp(event: KeyboardEvent): void {
    if (moveDirectionForKey(event.code) !== 0) {
      if (this.heldMoveKeys.delete(event.code)) event.preventDefault();
      return;
    }
    const direction = angleDirectionForKey(event.code);
    if (direction === 0) return;
    if (this.heldAngleKeys.delete(event.code)) event.preventDefault();
    if (this.currentAngleKeyDirection() === 0) {
      this.angleHoldStartedAt = undefined;
    } else {
      this.angleHoldStartedAt = performance.now();
    }
  }

  private currentAngleKeyDirection(): number {
    let direction = 0;
    for (const code of this.heldAngleKeys) direction += angleDirectionForKey(code);
    return clamp(direction, -1, 1);
  }

  private stopAngleAdjustment(): void {
    this.heldAngleKeys.clear();
    this.angleHoldStartedAt = undefined;
    this.nextGearCreakAt = 0;
  }

  private stopMoveInput(): void {
    this.heldMoveKeys.clear();
    this.heldMoveButtonDir = 0;
  }

  private handleBattlefieldPointerDown(pointer: Phaser.Input.Pointer): void {
    void this.audio.unlock();
    if (
      !pointer.wasTouch || pointer.worldX < 0 || pointer.worldX >= this.layout.aimWidth ||
      pointer.worldY < 0 || pointer.worldY >= this.layout.aimHeight || !this.canAim()
    ) return;
    this.activeAimPointerId = pointer.id;
    this.updateAngleFromPointer(pointer);
  }

  private handleBattlefieldPointerMove(pointer: Phaser.Input.Pointer): void {
    if (!pointer.wasTouch || !pointer.isDown || pointer.id !== this.activeAimPointerId) return;
    this.updateAngleFromPointer(pointer);
  }

  private updateAngleFromPointer(pointer: Phaser.Input.Pointer): void {
    const client = this.getClient();
    const tank = this.getVisualView().players.find((candidate) => candidate.playerId === client.playerId);
    if (!tank || !this.canAim()) return;
    const facing = tankFacing(tank);
    const barrelX = tank.x + facing * 4;
    const barrelY = tank.y - 21;
    const vectorX = pointer.worldX - barrelX;
    const vectorY = pointer.worldY - barrelY;
    const magnitude = Math.hypot(vectorX, vectorY);
    if (magnitude < 1) return;
    const cosine = clamp((vectorX * facing) / magnitude, -1, 1);
    const unsignedAngle = Math.acos(cosine) * (180 / Math.PI);
    const elevationAngle = vectorY <= 0 ? unsignedAngle : -unsignedAngle;
    this.angle = Math.round(clamp(elevationAngle, ANGLE_MIN, ANGLE_MAX) * 10) / 10;
    this.renderPowerAndPreview();
  }

  private selectItem(item: TankItemSelection): void {
    if (!this.canAim()) return;
    if (item !== "none" && (this.getClient().privateView.items?.[item] ?? 0) <= 0) return;
    this.selectedItem = item === "none" ? "none" : this.selectedItem === item ? "none" : item;
    this.audio.playItemSelect();
    this.renderItems();
    this.renderPowerAndPreview();
    this.refreshButtonStyles();
  }

  private startCharge(pointerId?: number): void {
    if (!this.canAim() || this.chargeStartedAt !== undefined) return;
    this.chargeStartedAt = performance.now();
    this.chargingPointerId = pointerId;
    this.power = 10;
    triggerSelectionFeedback();
    this.refreshButtonStyles();
  }

  private releaseCharge(send: boolean): void {
    if (this.chargeStartedAt === undefined) return;
    const elapsed = performance.now() - this.chargeStartedAt;
    this.power = chargedPower(elapsed);
    this.chargeStartedAt = undefined;
    this.chargingPointerId = undefined;
    if (send && this.canAim()) {
      const firedPower = Math.round(this.power * 10) / 10;
      this.lastOwnShotPower = firedPower;
      triggerPlacementFeedback();
      const payload: Record<string, unknown> = {
        angle: this.angle,
        power: firedPower,
        item: this.selectedItem
      };
      if (this.selectedItem === "grenade") {
        payload.fuseSeconds = this.grenadeFuse;
      }
      if (this.awaitingSnapshot && this.awaitingKind === "move") {
        this.pendingFireAfterMove = payload;
      } else {
        this.awaitingSnapshot = true;
        this.awaitingKind = "fire";
        this.tankFireTimes.set(this.getClient().playerId, this.time.now);
        this.startFlightAudio(this.getClient().publicView.turnNumber, this.selectedItem);
        this.getClient().sendAction({ type: "fire", payload });
      }
    }
    this.renderPowerAndPreview();
    this.refreshButtonStyles();
  }

  private cancelCharge(): void {
    this.releaseCharge(false);
  }

  private handleBlur(): void {
    this.cancelCharge();
    this.stopAngleAdjustment();
    this.stopMoveInput();
    this.activeAimPointerId = undefined;
  }

  private handleGameOut(): void {
    this.cancelCharge();
    this.stopMoveInput();
    this.activeAimPointerId = undefined;
  }

  private handleGlobalPointerUp(pointer: Phaser.Input.Pointer): void {
    this.heldMoveButtonDir = 0;
    if (pointer.id === this.activeAimPointerId) this.activeAimPointerId = undefined;
    if (this.chargingPointerId === undefined || pointer.id === this.chargingPointerId) {
      this.releaseCharge(true);
    }
  }

  private handleSpaceDown(event: KeyboardEvent): void {
    event.preventDefault();
    void this.audio.unlock();
    if (!event.repeat) this.startCharge();
  }

  private handleSpaceUp(event: KeyboardEvent): void {
    event.preventDefault();
    this.releaseCharge(true);
  }

  private startFlightAudio(shotId: number, item: TankItemSelection = "none"): void {
    this.soundingShotId = shotId;
    this.flightSafetyTimer?.remove(false);
    this.flightSafetyTimer = this.time.delayedCall(7_500, () => this.stopFlightAudio());
    void this.audio.resume().then((ready) => {
      if (!ready || this.soundingShotId !== shotId || this.shotAnimation?.impactStartedAt !== undefined) return;
      this.audio.playLaunch();
      if (item !== "grenade") {
        this.audio.playFlight();
      }
    });
  }

  private stopFlightAudio(): void {
    this.flightSafetyTimer?.remove(false);
    this.flightSafetyTimer = undefined;
    this.soundingShotId = undefined;
    this.audio.stopFlight();
  }

  private canAim(): boolean {
    const client = this.getClient();
    const view = client.publicView;
    return (
      view.roomPhase === "active" &&
      view.turnPhase !== "resolving" &&
      view.currentPlayerId === client.playerId &&
      !view.result &&
      !(this.awaitingSnapshot && this.awaitingKind === "fire") &&
      !this.shotAnimation
    );
  }

  private ensureSelectedItemAvailable(): void {
    if (this.selectedItem === "none") return;
    if ((this.getClient().privateView.items?.[this.selectedItem] ?? 0) <= 0) this.selectedItem = "none";
  }
}

function toTankBattleClient(
  context: GameClientContext,
  callbacks: Pick<TankBattleClient, "sendAction" | "requestPlayAgain" | "leaveFinishedGame">,
  previous: TankBattleClient | undefined
): TankBattleClient {
  return {
    playerId: context.playerId,
    version: context.version,
    serverTime: context.serverTime,
    receivedAt: previous && previous.serverTime === context.serverTime ? previous.receivedAt : performance.now(),
    connected: context.connected !== false,
    actionErrorRevision: context.actionError?.revision ?? 0,
    publicView: {
      ...(context.publicView as unknown as TankBattlePublicView),
      roomPhase: context.phase,
      rematchRequests: context.rematchRequests
    },
    privateView: context.privateView as unknown as TankBattlePrivateView,
    ...callbacks
  };
}

function syncResultDialog(gameUi: MountedGameUi, client: TankBattleClient, presentingShot: boolean): void {
  const view = client.publicView;
  const finished = view.roomPhase === "finished" && Boolean(view.result);
  if (!finished || presentingShot) {
    gameUi.setResult({ open: false, title: "", message: "" });
    return;
  }
  const requested = view.rematchRequests?.includes(client.playerId) ?? false;
  gameUi.setResult({
    open: true,
    title: view.result === "draw" ? "무승부" : view.winnerPlayerId === client.playerId ? "전장 승리" : "탱크 파괴",
    message: requested ? "상대의 재대결 응답을 기다리고 있습니다." : "새 지형에서 다시 싸우거나 로비로 돌아갈 수 있습니다.",
    primaryLabel: requested ? "대기 중…" : "다시 하기",
    primaryDisabled: requested,
    secondaryLabel: "나가기"
  });
}

function chargedPower(elapsedMs: number): number {
  return clamp(10 + elapsedMs / 15, 10, 100);
}

function moveDirectionForKey(code: string): -1 | 0 | 1 {
  if (code === "ArrowRight") return 1;
  if (code === "ArrowLeft") return -1;
  return 0;
}

function angleDirectionForKey(code: string): -1 | 0 | 1 {
  if (code === "ArrowUp") return 1;
  if (code === "ArrowDown") return -1;
  return 0;
}

function fuseSecondsForKey(code: string): number {
  if (code === "Digit1" || code === "Numpad1") return 1;
  if (code === "Digit2" || code === "Numpad2") return 2;
  if (code === "Digit3" || code === "Numpad3") return 3;
  if (code === "Digit4" || code === "Numpad4") return 4;
  if (code === "Digit5" || code === "Numpad5") return 5;
  return 0;
}

function clonePublicView(view: TankBattlePublicView): TankBattlePublicView {
  return {
    ...view,
    terrain: [...view.terrain],
    ...(view.terrainColumns ? { terrainColumns: view.terrainColumns.map((col) => col.map(([t, b]) => [t, b] as [number, number])) } : {}),
    players: view.players.map((player) => ({
      ...player,
      itemCounts: { ...player.itemCounts }
    })),
    ...(view.supplyCrates ? { supplyCrates: view.supplyCrates.map((crate) => ({ ...crate })) } : {}),
    ...(view.lastAirdrop ? {
      lastAirdrop: {
        ...view.lastAirdrop,
        crates: view.lastAirdrop.crates.map((crate) => ({ ...crate }))
      }
    } : {}),
    ...(view.lastShot ? {
      lastShot: {
        ...view.lastShot,
        trajectory: view.lastShot.trajectory.map((point) => ({ ...point })),
        damage: view.lastShot.damage.map((entry) => ({ ...entry })),
        ...(view.lastShot.impact ? { impact: { ...view.lastShot.impact } } : {}),
        ...(view.lastShot.bounces ? { bounces: view.lastShot.bounces.map((b) => ({ ...b })) } : {}),
        ...(view.lastShot.splitPoint ? { splitPoint: { ...view.lastShot.splitPoint } } : {}),
        ...(view.lastShot.subShots ? {
          subShots: view.lastShot.subShots.map((sub) => ({
            ...sub,
            trajectory: sub.trajectory.map((pt) => ({ ...pt })),
            ...(sub.impact ? { impact: { ...sub.impact } } : {})
          }))
        } : {}),
        ...(view.lastShot.crateExplosions ? {
          crateExplosions: view.lastShot.crateExplosions.map((exp) => ({ ...exp }))
        } : {})
      }
    } : {}),
    ...(view.rematchRequests ? { rematchRequests: [...view.rematchRequests] } : {})
  };
}

function pointAlongPath(path: Array<{ x: number; y: number }>, progress: number): { x: number; y: number } | undefined {
  if (path.length === 0) return undefined;
  const index = progress * (path.length - 1);
  const left = Math.floor(index);
  const right = Math.min(path.length - 1, left + 1);
  const mix = index - left;
  const a = path[left]!;
  const b = path[right]!;
  return { x: a.x + (b.x - a.x) * mix, y: a.y + (b.y - a.y) * mix };
}

function pointAtTimeMs(path: BattlePoint[], tMs: number): BattlePoint | undefined {
  if (path.length === 0) return undefined;
  if (path.length === 1) return path[0];
  const firstT = path[0]!.tMs ?? 0;
  if (tMs <= firstT) return path[0];
  const last = path[path.length - 1]!;
  const lastT = last.tMs ?? 1;
  if (tMs >= lastT) return last;

  for (let i = 0; i < path.length - 1; i += 1) {
    const a = path[i]!;
    const b = path[i + 1]!;
    const ta = a.tMs ?? 0;
    const tb = b.tMs ?? ta;
    if (tMs >= ta && tMs <= tb) {
      const span = Math.max(1, tb - ta);
      const mix = clamp((tMs - ta) / span, 0, 1);
      return {
        x: a.x + (b.x - a.x) * mix,
        y: a.y + (b.y - a.y) * mix,
        tMs
      };
    }
  }
  return last;
}
