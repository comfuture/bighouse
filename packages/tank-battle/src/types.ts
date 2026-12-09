export const WORLD_WIDTH = 1000;
export const WORLD_HEIGHT = 600;
export const TERRAIN_STEP = 8;
export const MAX_HEALTH = 100;
export const TURN_MS = 45_000;

export const GRENADE_FUSE_MIN = 1;
export const GRENADE_FUSE_MAX = 5;
export const GRENADE_FUSE_DEFAULT = 3;
export const SCATTER_SUB_COUNT = 5;
export const SUPPLY_DROP_INTERVAL_TURNS = 3;
export const MAX_ACTIVE_CRATES = 4;
export const MAX_MOVE_STEP_PX = 36;
export const FALL_DAMAGE_THRESHOLD_PX = 42;
export const CRATE_EXPLOSION_RADIUS = 64;
export const CRATE_MAX_DAMAGE = 38;
export const CRATE_SPLASH_RADIUS = 112;
export const CRATE_MAX_PARTICLE_DAMAGE = 12;

/** A vertical solid terrain interval `[topY, bottomY]` where `0 <= topY < bottomY <= WORLD_HEIGHT`. */
export type TerrainSpan = [number, number];
/** Ordered top-to-bottom non-overlapping solid spans at one x column. Empty `[]` is a bottomless abyss. */
export type TerrainColumn = TerrainSpan[];

export type TankItem = "megaBlast" | "warhead" | "scope" | "grenade" | "scatter";
export type TankItemSelection = TankItem | "none";

export type TankItems = Record<TankItem, number>;

export type BattlePoint = {
  x: number;
  y: number;
  tMs?: number;
};

export type GrenadeBounce = {
  x: number;
  y: number;
  tMs: number;
  speed: number;
};

export type SubProjectileShot = {
  trajectory: BattlePoint[];
  result: "impact" | "miss";
  impact?: BattlePoint;
  directHitPlayerId?: string;
  directHitCrateId?: number;
  explosionRadius: number;
  maxDamage: number;
};

export type CrateExplosion = {
  crateId: number;
  x: number;
  y: number;
  item: TankItem;
  explosionRadius: number;
  maxDamage: number;
  delayMs: number;
};

export type TankState = {
  playerId: string;
  displayName: string;
  seat: number;
  color: string;
  x: number;
  y: number;
  facing?: -1 | 1;
  health: number;
  maxHealth: number;
};

export type SupplyCrate = {
  id: number;
  x: number;
  y: number;
  item: TankItem;
  spawnedTurn: number;
};

export type AirdropRecord = {
  id: number;
  turnNumber: number;
  direction: -1 | 1;
  planeY: number;
  crates: SupplyCrate[];
};

export type ShotDamage = {
  playerId: string;
  directHitDamage: number;
  blastDamage: number;
  particleDamage: number;
  particleHits: number;
  particleSplashRadius: number;
  impactDistance: number;
  fallDamage: number;
  fellIntoAbyss?: boolean;
  totalDamage: number;
  remainingHealth: number;
};

export type BotAimHistoryEntry = {
  targetPlayerId: string;
  shots: number;
  outcome: "hit" | "undershoot" | "overshoot";
  signedHorizontalError: number;
  missDistance: number;
  angle: number;
  power: number;
};

export type LastShot = {
  id: number;
  resolved: boolean;
  shooterPlayerId: string;
  angle: number;
  power: number;
  item: TankItemSelection;
  wind: number;
  trajectory: BattlePoint[];
  result: "impact" | "miss";
  impact?: BattlePoint;
  directHitPlayerId?: string;
  explosionRadius: number;
  maxDamage: number;
  damage: ShotDamage[];
  debrisSeed: number;
  replayDurationMs: number;
  fuseSeconds?: number;
  fuseDurationMs?: number;
  bounces?: GrenadeBounce[];
  splitPoint?: BattlePoint;
  splitAtMs?: number;
  subShots?: SubProjectileShot[];
  crateExplosions?: CrateExplosion[];
};

export type PendingShotResolution = {
  terrain: number[];
  terrainColumns?: TerrainColumn[];
  tanks: TankState[];
  supplyCrates?: SupplyCrate[];
  damage: ShotDamage[];
  botAimUpdate?: {
    playerId: string;
    history: BotAimHistoryEntry;
  };
};

/**
 * Where the match stands. Exactly one of these holds, so a deadline, a pending
 * shot and a result can never coexist.
 */
export type TankTurn =
  /** No players seated yet. */
  | { kind: "idle" }
  /** `playerId` may move and fire until `deadline`. */
  | { kind: "aiming"; playerId: string; deadline: number }
  /** A shot is in the air: clients replay it until `deadline`, then `resolution` is applied. */
  | { kind: "resolving"; shooterPlayerId: string; deadline: number; resolution: PendingShotResolution }
  | { kind: "finished"; result: "win"; winnerPlayerId: string }
  | { kind: "finished"; result: "draw" };

export type TankBattleStageState = {
  worldWidth: number;
  worldHeight: number;
  terrainStep: number;
  terrainSeed: number;
  rngState: number;
  terrain: number[];
  terrainColumns?: TerrainColumn[];
  gravity: number;
  wind: number;
  tanks: TankState[];
  supplyCrates?: SupplyCrate[];
  nextCrateId?: number;
  nextAirdropFavoredSeat?: 0 | 1;
  lastAirdrop?: AirdropRecord;
  turn: TankTurn;
  turnNumber: number;
  botAimHistory: Record<string, BotAimHistoryEntry>;
  lastShot?: LastShot;
};

export type TankBattlePlayerState = {
  seat: number;
  color: string;
  items: TankItems;
};

export type TankBattlePlayerView = TankState & {
  itemCounts: TankItems;
};

export type TankBattlePublicView = {
  roomPhase?: "waiting" | "active" | "finished" | "closed";
  worldWidth: number;
  worldHeight: number;
  terrainStep: number;
  terrain: number[];
  terrainColumns?: TerrainColumn[];
  gravity: number;
  wind: number;
  players: TankBattlePlayerView[];
  supplyCrates?: SupplyCrate[];
  lastAirdrop?: AirdropRecord;
  turnPhase: "aiming" | "resolving";
  currentPlayerId?: string;
  turnNumber: number;
  turnDeadline?: number;
  winnerPlayerId?: string;
  result?: "win" | "draw";
  lastShot?: LastShot;
  rematchRequests?: string[];
};

export type TankBattlePrivateView = TankBattlePlayerState;
