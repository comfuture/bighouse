import type {
  ActionResult,
  BotDifficulty,
  BotGameContext,
  ClientGameAction,
  GameAction,
  GameContext,
  GameEvent,
  JsonObject,
  PlayerSeat,
  RoomState,
  ServerGamePlugin,
  TimerIntent,
  ValidationResult
} from "@bighouse/game-sdk/server";
import { createGameEventId, defineGameDefinition } from "@bighouse/game-sdk/server";
import { baseGameMetadata } from "./metadata";
import {
  carveTerrainColumns,
  clamp,
  computeFallDamage,
  findSupportSurfaceY,
  generateTerrainColumns,
  hashSeed,
  itemStats,
  moveTankOnTerrain,
  nextRandom,
  particleSplashDamage,
  resolveTerrainColumns,
  selectAirdropPlan,
  simulateGrenadeTrajectory,
  simulateScatterTrajectory,
  simulateTrajectory,
  spawnXForSeat,
  tankFacing,
  terrainTopHeights,
  windFromState,
  type TrajectoryResult
} from "./physics";
import {
  CRATE_EXPLOSION_RADIUS,
  CRATE_MAX_DAMAGE,
  CRATE_MAX_PARTICLE_DAMAGE,
  CRATE_SPLASH_RADIUS,
  GRENADE_FUSE_DEFAULT,
  GRENADE_FUSE_MAX,
  GRENADE_FUSE_MIN,
  MAX_HEALTH,
  MAX_MOVE_STEP_PX,
  SUPPLY_DROP_INTERVAL_TURNS,
  TERRAIN_STEP,
  TURN_MS,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type AirdropRecord,
  type BattlePoint,
  type BotAimHistoryEntry,
  type CrateExplosion,
  type LastShot,
  type PendingShotResolution,
  type ShotDamage,
  type SupplyCrate,
  type TankBattlePlayerState,
  type TankBattleStageState,
  type TankItem,
  type TankItemSelection,
  type TankItems,
  type TankState,
  type TankTurn,
  type TerrainColumn
} from "./types";

const playerColors = ["#49b6ff", "#ff6b5f"] as const;
const validItems = new Set<TankItem>(["megaBlast", "warhead", "scope", "grenade", "scatter"]);

export const gameMetadata = baseGameMetadata;

type AppliedLegacyResolution = PendingShotResolution & {
  legacyAlreadyApplied: true;
  legacyNextPlayerId: string;
};

/** Convert the flat turn fields stored before the turn union was introduced. */
export function normalizeLegacyTankBattleStage(stageState: JsonObject, room: RoomState): JsonObject {
  if (stageState.turn || (stageState.turnPhase !== "aiming" && stageState.turnPhase !== "resolving")) return stageState;

  const {
    turnPhase, currentPlayerId, turnDeadline, resolutionDeadline, pendingResolution, pendingNextPlayerId, result,
    winnerPlayerId, ...rest
  } = stageState;
  const playerId = typeof currentPlayerId === "string" ? currentPlayerId : undefined;
  const lastShot = rest.lastShot as LastShot | undefined;
  let turn: TankTurn = { kind: "idle" };
  if (result === "draw") {
    turn = { kind: "finished", result: "draw" };
  } else if (typeof winnerPlayerId === "string" && winnerPlayerId) {
    turn = { kind: "finished", result: "win", winnerPlayerId };
  } else if (turnPhase === "resolving" && typeof resolutionDeadline === "number" && Number.isFinite(resolutionDeadline)) {
    const shooterPlayerId = lastShot?.shooterPlayerId ?? playerId;
    if (shooterPlayerId) {
      // Older versions changed terrain and health when firing, not on the alarm.
      const resolution = pendingResolution as PendingShotResolution | undefined ?? ({
        terrain: rest.terrain as number[],
        tanks: rest.tanks as TankState[],
        damage: lastShot?.damage ?? [],
        legacyAlreadyApplied: true,
        legacyNextPlayerId: typeof pendingNextPlayerId === "string" ? pendingNextPlayerId : playerId ?? shooterPlayerId
      } satisfies AppliedLegacyResolution);
      turn = { kind: "resolving", shooterPlayerId, deadline: resolutionDeadline, resolution };
    }
  } else if (playerId) {
    const deadline = typeof turnDeadline === "number" && Number.isFinite(turnDeadline)
      ? turnDeadline
      : room.updatedAt + TURN_MS;
    turn = { kind: "aiming", playerId, deadline };
  }
  return { ...rest, botAimHistory: rest.botAimHistory ?? {}, turn };
}

export const tankBattleDefinition = defineGameDefinition(gameMetadata, {
  initialStageState(context): JsonObject {
    const seedValue = typeof context.room.config.seed === "string" ? context.room.config.seed : String(context.room.config.seed ?? "bighouse");
    const playerKey = context.players.map((player) => `${player.seat}:${player.playerId}`).join("|");
    const terrainSeed = hashSeed(`${seedValue}:${context.now}:${playerKey}`) || 1;
    const terrainColumns = generateTerrainColumns(terrainSeed);
    const terrain = terrainTopHeights(terrainColumns);
    // Seed the wind separately so the opening wind is not a function of the terrain shape.
    const randomWind = windFromState(hashSeed(`${seedValue}:${context.now}:${playerKey}:wind`) || 1);
    const tanks = context.players.map((player) => createTank(player, terrainColumns));
    const currentPlayerId = context.players[0]?.playerId;
    return {
      worldWidth: WORLD_WIDTH,
      worldHeight: WORLD_HEIGHT,
      terrainStep: TERRAIN_STEP,
      terrainSeed,
      rngState: randomWind.state,
      terrain,
      terrainColumns,
      gravity: 58,
      wind: randomWind.wind,
      tanks,
      supplyCrates: [],
      nextCrateId: 1,
      nextAirdropFavoredSeat: (terrainSeed & 1) as 0 | 1,
      botAimHistory: {},
      turn: currentPlayerId ? { kind: "aiming", playerId: currentPlayerId, deadline: context.now + TURN_MS } : { kind: "idle" },
      turnNumber: 1
    } satisfies TankBattleStageState as unknown as JsonObject;
  },

  initialPlayerState(player: PlayerSeat): JsonObject {
    return {
      seat: player.seat,
      color: playerColors[player.seat] ?? "#fbbf24",
      items: initialItems()
    } satisfies TankBattlePlayerState as unknown as JsonObject;
  },

  validateAction(context: GameContext, action: ClientGameAction): ValidationResult {
    if (action.type !== "fire" && action.type !== "move") {
      return { ok: false, code: "invalid_action", message: "Unsupported tank battle action" };
    }
    if (context.state.phase !== "active") {
      return { ok: false, code: "invalid_action", message: "Tank battle is not active" };
    }
    const stage = tankBattleStage(context.state.stageState);
    if (stage.turn.kind === "finished") {
      return { ok: false, code: "invalid_action", message: "Tank battle is already finished" };
    }
    if (stage.turn.kind === "resolving") {
      return { ok: false, code: "shot_resolving", message: "The previous shot is still resolving" };
    }
    if (stage.turn.kind !== "aiming" || action.playerId !== stage.turn.playerId) {
      return { ok: false, code: "invalid_turn", message: "It is not this player's turn" };
    }
    const tank = stage.tanks.find((candidate) => candidate.playerId === action.playerId);
    if (!tank || tank.health <= 0) {
      return { ok: false, code: "invalid_action", message: "Player has no active tank" };
    }

    if (action.type === "move") {
      if (context.now > stage.turn.deadline) {
        return { ok: false, code: "invalid_action", message: "Turn time limit has expired" };
      }
      const parsedMove = parseMovePayload(action.payload);
      if (!parsedMove.ok) return parsedMove;
      return { ok: true };
    }

    const parsed = parseFirePayload(action.payload);
    if (!parsed.ok) return parsed;
    if (parsed.item !== "none") {
      const playerState = tankBattlePlayer(context.state.playerStates[action.playerId]);
      if ((playerState.items[parsed.item] ?? 0) <= 0) {
        return { ok: false, code: "invalid_action", message: "Selected item is not available" };
      }
    }
    return { ok: true };
  },

  applyAction(context: GameContext, action: ClientGameAction): ActionResult {
    if (action.type === "move") {
      return applyMoveAction(context, action);
    }
    return applyFireAction(context, action);
  },

  applyTimer(context: GameContext, timer: TimerIntent): ActionResult {
    const state = context.state;
    const stage = tankBattleStage(state.stageState);
    const turn = stage.turn;
    const unchanged = { state, events: [] };
    // Only the timer set for the turn that is still running may act.
    if (
      timer.kind !== "turn_timeout" ||
      state.phase !== "active" ||
      timer.payload?.turnNumber !== stage.turnNumber ||
      (turn.kind !== "aiming" && turn.kind !== "resolving") ||
      context.now < turn.deadline
    ) {
      return unchanged;
    }

    if (turn.kind === "aiming") {
      if (timer.payload?.playerId !== turn.playerId) return unchanged;
      const { nextPlayerId, airdropEvent } = startNextTurn(stage, state.players, turn.playerId, context.now);
      const events: GameEvent[] = [
        event("tankBattle.turnTimedOut", "system", { playerId: turn.playerId, ...(nextPlayerId ? { nextPlayerId } : {}) }, context.now)
      ];
      if (airdropEvent) events.push(airdropEvent);
      return { state, events };
    }

    if (timer.payload?.reason !== "shot_resolution") return unchanged;
    const { resolution, shooterPlayerId } = turn;
    if ("legacyAlreadyApplied" in resolution) {
      // The older firing path already emitted all shot effects. Only release the turn.
      const { legacyNextPlayerId } = resolution as AppliedLegacyResolution;
      if (stage.lastShot) stage.lastShot = { ...stage.lastShot, resolved: true };
      advanceTurnClock(stage);
      stage.turn = { kind: "aiming", playerId: legacyNextPlayerId, deadline: context.now + TURN_MS };
      return {
        state,
        events: [event("tankBattle.turnChanged", "public", {
          previousPlayerId: shooterPlayerId,
          currentPlayerId: legacyNextPlayerId,
          wind: stage.wind
        }, context.now)]
      };
    }
    stage.terrain = resolution.terrain;
    if (resolution.terrainColumns) stage.terrainColumns = resolution.terrainColumns;
    stage.tanks = resolution.tanks;
    if (resolution.supplyCrates) stage.supplyCrates = resolution.supplyCrates;
    if (resolution.botAimUpdate) {
      stage.botAimHistory = { ...stage.botAimHistory, [resolution.botAimUpdate.playerId]: resolution.botAimUpdate.history };
    }

    const events: GameEvent[] = [];
    if (stage.lastShot) {
      stage.lastShot = { ...stage.lastShot, resolved: true, damage: resolution.damage };
      events.push(event("tankBattle.shotResolved", "public", stage.lastShot as unknown as JsonObject, context.now));
      if (stage.lastShot.impact) {
        events.push(event("tankBattle.terrainChanged", "public", {
          impact: stage.lastShot.impact,
          explosionRadius: stage.lastShot.explosionRadius,
          debrisSeed: stage.lastShot.debrisSeed
        }, context.now));
      }
      if (stage.lastShot.crateExplosions && stage.lastShot.crateExplosions.length > 0) {
        events.push(event("tankBattle.supplyExploded", "public", {
          crates: stage.lastShot.crateExplosions as unknown as JsonObject[]
        }, context.now));
      }
    }
    for (const entry of resolution.damage) {
      events.push(event("tankBattle.tankDamaged", "public", entry as unknown as JsonObject, context.now));
    }

    const livingTanks = stage.tanks.filter((tank) => tank.health > 0);
    if (stage.tanks.length >= 2 && livingTanks.length <= 1) {
      state.phase = "finished";
      const winner = livingTanks[0];
      if (winner) {
        stage.turn = { kind: "finished", result: "win", winnerPlayerId: winner.playerId };
        events.push(event("tankBattle.gameWon", "system", { winnerPlayerId: winner.playerId }, context.now));
      } else {
        stage.turn = { kind: "finished", result: "draw" };
        events.push(event("tankBattle.gameDrawn", "system", { reason: "mutual_destruction" }, context.now));
      }
    } else {
      // The next player is picked after damage is applied, so a tank this shot destroyed is skipped.
      const { nextPlayerId, airdropEvent } = startNextTurn(stage, state.players, shooterPlayerId, context.now);
      events.push(event("tankBattle.turnChanged", "public", {
        previousPlayerId: shooterPlayerId,
        ...(nextPlayerId ? { currentPlayerId: nextPlayerId } : {}),
        wind: stage.wind
      }, context.now));
      if (airdropEvent) events.push(airdropEvent);
    }
    return { state, events };
  },

  getPublicView(context: GameContext): JsonObject {
    const stage = tankBattleStage(context.state.stageState);
    const columns = resolveTerrainColumns(stage.terrain, stage.terrainColumns, stage.worldHeight);
    return {
      worldWidth: stage.worldWidth,
      worldHeight: stage.worldHeight,
      terrainStep: stage.terrainStep,
      terrain: stage.terrain,
      terrainColumns: columns,
      gravity: stage.gravity,
      wind: stage.wind,
      players: context.state.players.map((player) => {
        const tank = stage.tanks.find((candidate) => candidate.playerId === player.playerId);
        const privateState = tankBattlePlayer(context.state.playerStates[player.playerId]);
        return {
          ...(tank ?? createTank(player, columns)),
          displayName: player.displayName ?? player.playerId,
          itemCounts: { ...privateState.items }
        };
      }),
      supplyCrates: (stage.supplyCrates ?? []).map((crate) => ({ ...crate })),
      ...(stage.lastAirdrop ? { lastAirdrop: stage.lastAirdrop } : {}),
      turnNumber: stage.turnNumber,
      ...publicTurn(stage.turn),
      ...(stage.lastShot ? { lastShot: stage.lastShot } : {})
    };
  },

  getPrivateView(context: GameContext, playerId: string): JsonObject {
    return tankBattlePlayer(context.state.playerStates[playerId]) as unknown as JsonObject;
  },

  nextTimers(context: GameContext): TimerIntent[] {
    const stage = tankBattleStage(context.state.stageState);
    const turn = stage.turn;
    if (context.state.phase !== "active") return [];
    if (turn.kind === "resolving") {
      return [{
        id: "tank-battle-shot-resolution",
        kind: "turn_timeout",
        runAt: turn.deadline,
        payload: { reason: "shot_resolution", turnNumber: stage.turnNumber }
      }];
    }
    if (turn.kind === "aiming") {
      return [{
        id: "tank-battle-turn-timeout",
        kind: "turn_timeout",
        runAt: turn.deadline,
        payload: { playerId: turn.playerId, turnNumber: stage.turnNumber }
      }];
    }
    return [];
  },

  getBotDecision(context) {
    const turn = botAimingTurn(context);
    if (!turn) return null;
    const { shooter, target, stage } = turn;
    const { items } = tankBattlePlayer(context.state.playerStates[shooter.playerId]);
    // Scope shows a preview in the client and has the same shot effects as "none".
    const ammunition: TankItemSelection[] = ["none"];
    if (items.megaBlast > 0) ammunition.push("megaBlast");
    if (items.warhead > 0) ammunition.push("warhead");
    if (items.grenade > 0) ammunition.push("grenade");
    if (items.scatter > 0) ammunition.push("scatter");

    // Discretize the game's continuous controls without scoring the shots.
    const choices: GameAction[] = [];
    for (const angle of [20, 35, 50, 65, 80]) {
      for (const power of [20, 35, 50, 65, 80, 95]) {
        for (const item of ammunition) {
          choices.push({
            type: "fire",
            payload: item === "grenade" ? { angle, power, item, fuseSeconds: GRENADE_FUSE_DEFAULT } : { angle, power, item }
          });
        }
      }
    }
    return {
      instructions: [
        "Choose a Tank Battle move to win the game. Coordinates are pixels with y increasing downward.",
        "Terrain gives the ground y at each terrainStep along x. Positive wind blows right.",
        "megaBlast has a wider effect, warhead deals high direct damage, grenade bounces and explodes after a fuse, and scatter splits into 5 mini-missiles. Shooting dropped supply crates detonates them with splash damage."
      ].join(" "),
      state: {
        shooter: { x: shooter.x, y: shooter.y, health: shooter.health, facing: tankFacing(shooter) },
        target: { x: target.x, y: target.y, health: target.health },
        items,
        terrain: stage.terrain,
        terrainStep: stage.terrainStep,
        wind: stage.wind,
        gravity: stage.gravity,
        supplyCrates: stage.supplyCrates ?? [],
        ...(stage.lastShot && {
          previousShot: {
            by: stage.lastShot.shooterPlayerId === shooter.playerId ? "self" : "opponent",
            angle: stage.lastShot.angle,
            power: stage.lastShot.power,
            wind: stage.lastShot.wind,
            result: stage.lastShot.result,
            impact: stage.lastShot.impact
          }
        })
      },
      choices
    };
  },

  selectBotAction(context: BotGameContext): GameAction | null {
    return selectTankBattleBotAction(context);
  }
});

export const tankBattleGamePlugin = {
  gameMetadata,
  gameDefinition: tankBattleDefinition
} satisfies ServerGamePlugin;

function applyMoveAction(context: GameContext, action: ClientGameAction): ActionResult {
  const parsed = parseMovePayload(action.payload);
  if (!parsed.ok) {
    throw new Error("Tank battle move payload must be validated before applying");
  }
  const state = context.state;
  const stage = tankBattleStage(state.stageState);
  const tank = stage.tanks.find((candidate) => candidate.playerId === action.playerId);
  if (!tank) {
    throw new Error("Tank battle mover must exist before applying");
  }
  const columns = resolveTerrainColumns(stage.terrain, stage.terrainColumns, stage.worldHeight);
  const crates = [...(stage.supplyCrates ?? [])];

  const moveResult = moveTankOnTerrain({
    columns,
    tank,
    dx: parsed.dx,
    crates,
    terrainStep: stage.terrainStep,
    worldWidth: stage.worldWidth,
    worldHeight: stage.worldHeight
  });

  tank.x = moveResult.x;
  tank.y = moveResult.y;
  tank.facing = moveResult.facing;

  const events: GameEvent[] = [
    event("tankBattle.tankMoved", "public", {
      playerId: action.playerId,
      x: tank.x,
      y: tank.y,
      facing: tank.facing,
      moved: moveResult.moved
    }, context.now)
  ];

  // Award collected supply crates
  if (moveResult.collectedCrateIds.length > 0) {
    const collectedSet = new Set(moveResult.collectedCrateIds);
    const playerState = tankBattlePlayer(state.playerStates[action.playerId]);
    const remainingCrates: SupplyCrate[] = [];
    for (const crate of crates) {
      if (collectedSet.has(crate.id)) {
        playerState.items[crate.item] = (playerState.items[crate.item] ?? 0) + 1;
        events.push(event("tankBattle.supplyCollected", "public", {
          playerId: action.playerId,
          crateId: crate.id,
          item: crate.item,
          x: crate.x,
          y: crate.y,
          newCount: playerState.items[crate.item]
        }, context.now));
      } else {
        remainingCrates.push(crate);
      }
    }
    stage.supplyCrates = remainingCrates;
    state.playerStates[action.playerId] = playerState as unknown as JsonObject;
  }

  // Handle fall damage or instant defeat from falling into the abyss
  if (moveResult.fellIntoAbyss) {
    const previousHealth = tank.health;
    tank.health = 0;
    events.push(event("tankBattle.tankFell", "public", {
      playerId: action.playerId,
      fellIntoAbyss: true,
      fallDistance: moveResult.fallDistance,
      fallDamage: previousHealth,
      remainingHealth: 0
    }, context.now));
  } else if (moveResult.fallDamage > 0) {
    const appliedFallDamage = Math.min(tank.health, moveResult.fallDamage);
    tank.health = Math.max(0, tank.health - appliedFallDamage);
    events.push(event("tankBattle.tankFell", "public", {
      playerId: action.playerId,
      fellIntoAbyss: false,
      fallDistance: moveResult.fallDistance,
      fallDamage: appliedFallDamage,
      remainingHealth: tank.health
    }, context.now));
  }

  if (tank.health <= 0) {
    const livingTanks = stage.tanks.filter((candidate) => candidate.health > 0);
    if (stage.tanks.length >= 2 && livingTanks.length <= 1) {
      state.phase = "finished";
      const winner = livingTanks[0];
      if (winner) {
        stage.turn = { kind: "finished", result: "win", winnerPlayerId: winner.playerId };
        events.push(event("tankBattle.gameWon", "system", { winnerPlayerId: winner.playerId }, context.now));
      } else {
        stage.turn = { kind: "finished", result: "draw" };
        events.push(event("tankBattle.gameDrawn", "system", { reason: "mutual_destruction" }, context.now));
      }
    }
  }

  state.stageState = stage as unknown as JsonObject;
  return { state, events };
}

function applyFireAction(context: GameContext, action: ClientGameAction): ActionResult {
  const parsed = parseFirePayload(action.payload);
  if (!parsed.ok) {
    throw new Error("Tank battle fire payload must be validated before applying");
  }
  const state = context.state;
  const stage = tankBattleStage(state.stageState);
  const shooter = stage.tanks.find((tank) => tank.playerId === action.playerId);
  if (!shooter) {
    throw new Error("Tank battle shooter must exist before applying");
  }
  const playerState = tankBattlePlayer(state.playerStates[action.playerId]);
  if (parsed.item !== "none") {
    playerState.items[parsed.item] -= 1;
    state.playerStates[action.playerId] = playerState as unknown as JsonObject;
  }

  const facing = tankFacing(shooter);
  const firedWind = stage.wind;
  const baseColumns = resolveTerrainColumns(stage.terrain, stage.terrainColumns, stage.worldHeight);
  const muzzleStart = { x: shooter.x + facing * 19, y: shooter.y - 20 };
  const debrisSeed = hashSeed(`${stage.terrainSeed}:${stage.turnNumber}:${action.playerId}`);
  const stats = itemStats(parsed.item);

  let resolvedColumns: TerrainColumn[] = baseColumns.map((col) => col.map(([t, b]) => [t, b]));
  const resolvedTanks = stage.tanks.map((tank) => ({ ...tank }));
  const oldTankY = new Map<string, number>(resolvedTanks.map((tank) => [tank.playerId, tank.y]));

  const activeCrates = stage.supplyCrates ?? [];
  type BlastEvent = {
    impact: BattlePoint;
    directHitPlayerId?: string;
    directHitCrateId?: number;
    explosionRadius: number;
    maxDamage: number;
    particleSplashRadius: number;
    maxParticleDamage: number;
    subIndex: number;
    chainDepth: number;
  };
  const pendingBlasts: BlastEvent[] = [];

  let lastShot: LastShot;
  let botTrajectory: TrajectoryResult;

  if (parsed.item === "grenade") {
    const grenade = simulateGrenadeTrajectory({
      start: muzzleStart,
      facing,
      angle: parsed.angle,
      power: parsed.power,
      gravity: stage.gravity,
      wind: firedWind,
      terrain: stage.terrain,
      terrainColumns: baseColumns,
      tanks: stage.tanks,
      shooterPlayerId: action.playerId,
      worldWidth: stage.worldWidth,
      worldHeight: stage.worldHeight,
      terrainStep: stage.terrainStep,
      fuseSeconds: parsed.fuseSeconds
    });
    botTrajectory = grenade;
    if (grenade.impact) {
      pendingBlasts.push({
        impact: grenade.impact,
        explosionRadius: stats.explosionRadius,
        maxDamage: stats.maxDamage,
        particleSplashRadius: stats.particleSplashRadius,
        maxParticleDamage: stats.maxParticleDamage,
        subIndex: 0,
        chainDepth: 0
      });
    }
    const replayDurationMs = grenade.impact
      ? grenade.fuseDurationMs + 980
      : Math.max(950, grenade.fuseDurationMs + 260);
    lastShot = {
      id: stage.turnNumber,
      resolved: false,
      shooterPlayerId: action.playerId,
      angle: parsed.angle,
      power: parsed.power,
      item: parsed.item,
      wind: firedWind,
      trajectory: grenade.trajectory,
      result: grenade.result,
      explosionRadius: grenade.impact ? stats.explosionRadius : 0,
      maxDamage: grenade.impact ? stats.maxDamage : 0,
      damage: [],
      debrisSeed,
      replayDurationMs,
      fuseSeconds: grenade.fuseSeconds,
      fuseDurationMs: grenade.fuseDurationMs,
      bounces: grenade.bounces,
      ...(grenade.impact ? { impact: grenade.impact } : {})
    };
  } else if (parsed.item === "scatter") {
    const scatter = simulateScatterTrajectory({
      start: muzzleStart,
      facing,
      angle: parsed.angle,
      power: parsed.power,
      gravity: stage.gravity,
      wind: firedWind,
      terrain: stage.terrain,
      terrainColumns: baseColumns,
      tanks: stage.tanks,
      crates: activeCrates,
      shooterPlayerId: action.playerId,
      worldWidth: stage.worldWidth,
      worldHeight: stage.worldHeight,
      terrainStep: stage.terrainStep
    });
    botTrajectory = {
      trajectory: scatter.subShots[2]?.trajectory ?? scatter.trajectory,
      result: scatter.result,
      ...(scatter.impact ? { impact: scatter.impact } : {}),
      ...(scatter.directHitPlayerId ? { directHitPlayerId: scatter.directHitPlayerId } : {})
    };
    scatter.subShots.forEach((sub, idx) => {
      if (sub.impact) {
        pendingBlasts.push({
          impact: sub.impact,
          ...(sub.directHitPlayerId ? { directHitPlayerId: sub.directHitPlayerId } : {}),
          ...(sub.directHitCrateId !== undefined ? { directHitCrateId: sub.directHitCrateId } : {}),
          explosionRadius: sub.explosionRadius,
          maxDamage: sub.maxDamage,
          particleSplashRadius: stats.particleSplashRadius,
          maxParticleDamage: stats.maxParticleDamage,
          subIndex: idx,
          chainDepth: 0
        });
      }
    });
    let maxSubEndMs = scatter.splitAtMs + 600;
    for (const sub of scatter.subShots) {
      const tail = sub.trajectory[sub.trajectory.length - 1];
      if (tail?.tMs && tail.tMs > maxSubEndMs) maxSubEndMs = tail.tMs;
    }
    const replayDurationMs = Math.min(5_200, Math.max(2_200, Math.round(maxSubEndMs * 0.72 + 1_150)));
    lastShot = {
      id: stage.turnNumber,
      resolved: false,
      shooterPlayerId: action.playerId,
      angle: parsed.angle,
      power: parsed.power,
      item: parsed.item,
      wind: firedWind,
      trajectory: scatter.trajectory,
      result: scatter.result,
      explosionRadius: pendingBlasts.length > 0 ? stats.explosionRadius : 0,
      maxDamage: pendingBlasts.length > 0 ? stats.maxDamage : 0,
      damage: [],
      debrisSeed,
      replayDurationMs,
      ...(scatter.splitPoint ? { splitPoint: scatter.splitPoint } : {}),
      splitAtMs: scatter.splitAtMs,
      subShots: scatter.subShots,
      ...(scatter.impact ? { impact: scatter.impact } : {}),
      ...(scatter.directHitPlayerId ? { directHitPlayerId: scatter.directHitPlayerId } : {})
    };
  } else {
    const trajectory = simulateTrajectory({
      start: muzzleStart,
      facing,
      angle: parsed.angle,
      power: parsed.power,
      gravity: stage.gravity,
      wind: firedWind,
      terrain: stage.terrain,
      terrainColumns: baseColumns,
      tanks: stage.tanks,
      crates: activeCrates,
      shooterPlayerId: action.playerId,
      worldWidth: stage.worldWidth,
      worldHeight: stage.worldHeight,
      terrainStep: stage.terrainStep
    });
    botTrajectory = trajectory;
    if (trajectory.impact) {
      pendingBlasts.push({
        impact: trajectory.impact,
        ...(trajectory.directHitPlayerId ? { directHitPlayerId: trajectory.directHitPlayerId } : {}),
        ...(trajectory.directHitCrateId !== undefined ? { directHitCrateId: trajectory.directHitCrateId } : {}),
        explosionRadius: stats.explosionRadius,
        maxDamage: stats.maxDamage,
        particleSplashRadius: stats.particleSplashRadius,
        maxParticleDamage: stats.maxParticleDamage,
        subIndex: 0,
        chainDepth: 0
      });
    }
    lastShot = {
      id: stage.turnNumber,
      resolved: false,
      shooterPlayerId: action.playerId,
      angle: parsed.angle,
      power: parsed.power,
      item: parsed.item,
      wind: firedWind,
      trajectory: trajectory.trajectory,
      result: trajectory.result,
      explosionRadius: trajectory.impact ? stats.explosionRadius : 0,
      maxDamage: trajectory.impact ? stats.maxDamage : 0,
      damage: [],
      debrisSeed,
      replayDurationMs: trajectory.impact
        ? Math.min(4_200, Math.max(1_900, 1_150 + trajectory.trajectory.length * 14))
        : Math.min(3_200, Math.max(1_100, 780 + trajectory.trajectory.length * 12)),
      ...(trajectory.impact ? { impact: trajectory.impact } : {}),
      ...(trajectory.directHitPlayerId ? { directHitPlayerId: trajectory.directHitPlayerId } : {})
    };
  }

  // Process all blasts plus secondary/chain-reaction supply crate explosions
  const accByPlayer = new Map<string, {
    directHitDamage: number;
    blastDamage: number;
    particleDamage: number;
    particleHits: number;
    particleSplashRadius: number;
    minImpactDistance: number;
  }>();
  const detonatedCrateIds = new Set<number>();
  const crateExplosions: CrateExplosion[] = [];
  let totalProcessedBlasts = 0;

  for (let queueIdx = 0; queueIdx < pendingBlasts.length; queueIdx += 1) {
    const blast = pendingBlasts[queueIdx]!;
    totalProcessedBlasts += 1;
    resolvedColumns = carveTerrainColumns(
      resolvedColumns,
      blast.impact,
      blast.explosionRadius,
      stage.worldHeight,
      stage.terrainStep
    );

    for (const tank of resolvedTanks) {
      if (tank.health <= 0) continue;
      const blastDistance = Math.hypot(blast.impact.x - tank.x, blast.impact.y - (tank.y - 8));
      const existing = accByPlayer.get(tank.playerId) ?? {
        directHitDamage: 0,
        blastDamage: 0,
        particleDamage: 0,
        particleHits: 0,
        particleSplashRadius: blast.particleSplashRadius,
        minImpactDistance: blastDistance
      };
      existing.minImpactDistance = Math.min(existing.minImpactDistance, blastDistance);

      const alreadyAllocated = existing.directHitDamage + existing.blastDamage + existing.particleDamage;
      const remainingTankHp = Math.max(0, tank.health - alreadyAllocated);
      const perBlastBudget = Math.min(blast.maxDamage, remainingTankHp);

      const rawDirect = blast.directHitPlayerId === tank.playerId ? blast.maxDamage : 0;
      const directHitDamage = Math.min(rawDirect, perBlastBudget);
      const rawBlast = directHitDamage > 0
        ? 0
        : Math.max(0, Math.round(blast.maxDamage * (1 - blastDistance / blast.explosionRadius)));
      const blastDamage = Math.min(rawBlast, Math.max(0, perBlastBudget - directHitDamage));
      const particle = !blast.directHitPlayerId && blastDamage === 0
        ? particleSplashDamage({
            impact: blast.impact,
            target: tank,
            explosionRadius: blast.explosionRadius,
            splashRadius: blast.particleSplashRadius,
            maxParticleDamage: blast.maxParticleDamage,
            seed: debrisSeed + blast.subIndex * 31 + queueIdx * 17
          })
        : {
            damage: 0,
            fragmentHits: 0,
            distance: Math.round(blastDistance * 100) / 100,
            splashRadius: blast.particleSplashRadius
          };
      const particleDamage = Math.min(particle.damage, Math.max(0, perBlastBudget - directHitDamage - blastDamage));

      existing.directHitDamage += directHitDamage;
      existing.blastDamage += blastDamage;
      existing.particleDamage += particleDamage;
      existing.particleHits += particle.fragmentHits;
      existing.particleSplashRadius = Math.max(existing.particleSplashRadius, particle.splashRadius);
      accByPlayer.set(tank.playerId, existing);
    }

    // Any supply crate struck directly or caught in this blast detonates with splash damage!
    for (const crate of activeCrates) {
      if (detonatedCrateIds.has(crate.id)) continue;
      const hitByBlast =
        blast.directHitCrateId === crate.id ||
        Math.hypot(blast.impact.x - crate.x, blast.impact.y - crate.y) <= blast.explosionRadius * 1.05;
      if (!hitByBlast) continue;
      detonatedCrateIds.add(crate.id);
      const nextDepth = blast.chainDepth + 1;
      crateExplosions.push({
        crateId: crate.id,
        x: crate.x,
        y: crate.y,
        item: crate.item,
        explosionRadius: CRATE_EXPLOSION_RADIUS,
        maxDamage: CRATE_MAX_DAMAGE,
        delayMs: Math.min(600, nextDepth * 150)
      });
      pendingBlasts.push({
        impact: { x: crate.x, y: crate.y },
        explosionRadius: CRATE_EXPLOSION_RADIUS,
        maxDamage: CRATE_MAX_DAMAGE,
        particleSplashRadius: CRATE_SPLASH_RADIUS,
        maxParticleDamage: CRATE_MAX_PARTICLE_DAMAGE,
        subIndex: 100 + crate.id,
        chainDepth: nextDepth
      });
    }
  }

  if (crateExplosions.length > 0) {
    lastShot = {
      ...lastShot,
      crateExplosions,
      replayDurationMs: Math.min(7_200, lastShot.replayDurationMs + Math.min(750, 260 + crateExplosions.length * 150))
    };
  }

  // Settle all tanks onto post-blast 2D terrain (cave landings with fall damage, or abyss instant defeat!)
  const damage: ShotDamage[] = [];
  if (totalProcessedBlasts > 0) {
    for (const tank of resolvedTanks) {
      if (tank.health <= 0) continue;
      const acc = accByPlayer.get(tank.playerId);
      const directHitDamage = acc?.directHitDamage ?? 0;
      const blastDamage = acc?.blastDamage ?? 0;
      const particleDamage = acc?.particleDamage ?? 0;
      const impactDamage = directHitDamage + blastDamage + particleDamage;

      const oldY = oldTankY.get(tank.playerId) ?? tank.y;
      const supportY = findSupportSurfaceY(resolvedColumns, tank.x, oldY + 10, stage.terrainStep, 4);

      let fallDamage = 0;
      let fellIntoAbyss = false;
      if (supportY === null) {
        // Ground completely destroyed underneath -> tank falls into the bottomless abyss (instant defeat!)
        fellIntoAbyss = true;
        fallDamage = Math.max(0, tank.health - impactDamage);
        tank.y = stage.worldHeight + 40;
      } else {
        const nextY = supportY - 10;
        const fallDistance = Math.max(0, nextY - oldY);
        const rawFallDamage = computeFallDamage(fallDistance);
        fallDamage = Math.min(rawFallDamage, Math.max(0, tank.health - impactDamage));
        tank.y = Math.round(nextY * 100) / 100;
      }

      const totalDamage = impactDamage + fallDamage;
      if (totalDamage > 0 || fellIntoAbyss) {
        tank.health = fellIntoAbyss ? 0 : Math.max(0, tank.health - totalDamage);
        damage.push({
          playerId: tank.playerId,
          directHitDamage,
          blastDamage,
          particleDamage,
          particleHits: acc?.particleHits ?? 0,
          particleSplashRadius: acc?.particleSplashRadius ?? stats.particleSplashRadius,
          impactDistance: Math.round((acc?.minImpactDistance ?? 0) * 100) / 100,
          fallDamage,
          ...(fellIntoAbyss ? { fellIntoAbyss: true } : {}),
          totalDamage,
          remainingHealth: tank.health
        });
      }
    }
  }

  // Surviving un-detonated supply crates settle onto post-blast terrain or drop into the abyss
  const resolvedCrates: SupplyCrate[] = [];
  for (const crate of activeCrates) {
    if (detonatedCrateIds.has(crate.id)) continue;
    const supportY = findSupportSurfaceY(resolvedColumns, crate.x, crate.y + 12, stage.terrainStep, 4);
    if (supportY === null) continue;
    resolvedCrates.push({ ...crate, y: Math.round((supportY - 12) * 10) / 10 });
  }

  const resolvedTerrain = terrainTopHeights(resolvedColumns, stage.worldHeight);
  stage.lastShot = lastShot;
  const botAimUpdate = createBotAimUpdate(stage, state.players, action.playerId, parsed.angle, parsed.power, botTrajectory);
  stage.turn = {
    kind: "resolving",
    shooterPlayerId: action.playerId,
    deadline: context.now + lastShot.replayDurationMs,
    resolution: {
      terrain: resolvedTerrain,
      terrainColumns: resolvedColumns,
      tanks: resolvedTanks,
      supplyCrates: resolvedCrates,
      damage,
      ...(botAimUpdate ? { botAimUpdate } : {})
    } satisfies PendingShotResolution
  };

  const events: GameEvent[] = [
    event("tankBattle.shotFired", "public", {
      playerId: action.playerId,
      angle: parsed.angle,
      power: parsed.power,
      item: parsed.item,
      ...(parsed.item === "grenade" ? { fuseSeconds: parsed.fuseSeconds } : {}),
      wind: firedWind
    }, context.now)
  ];
  if (parsed.item !== "none") {
    events.push(event("tankBattle.itemUsed", "public", {
      playerId: action.playerId,
      item: parsed.item,
      remaining: playerState.items[parsed.item]
    }, context.now));
  }

  state.stageState = stage as unknown as JsonObject;
  return { state, events };
}

function createTank(player: PlayerSeat, terrainColumns: TerrainColumn[]): TankState {
  const x = spawnXForSeat(player.seat);
  const supportY = findSupportSurfaceY(terrainColumns, x, 0, TERRAIN_STEP, 4) ?? WORLD_HEIGHT - 10;
  return {
    playerId: player.playerId,
    displayName: player.displayName ?? player.playerId,
    seat: player.seat,
    color: playerColors[player.seat] ?? "#fbbf24",
    x,
    y: Math.round((supportY - 10) * 100) / 100,
    facing: player.seat === 0 ? 1 : -1,
    health: MAX_HEALTH,
    maxHealth: MAX_HEALTH
  };
}

function initialItems(): TankItems {
  return { megaBlast: 2, warhead: 2, scope: 2, grenade: 2, scatter: 2 };
}

export function tankBattleStage(value: JsonObject): TankBattleStageState {
  return value as unknown as TankBattleStageState;
}

/** The turn as the flat fields clients read. */
function publicTurn(turn: TankTurn): JsonObject {
  switch (turn.kind) {
    case "idle":
      return { turnPhase: "aiming" };
    case "aiming":
      // The host reads `currentPlayerId` to schedule bot turns.
      return { turnPhase: "aiming", currentPlayerId: turn.playerId, turnDeadline: turn.deadline };
    case "resolving":
      return { turnPhase: "resolving", currentPlayerId: turn.shooterPlayerId };
    case "finished":
      return { turnPhase: "resolving", result: turn.result, ...(turn.result === "win" ? { winnerPlayerId: turn.winnerPlayerId } : {}) };
  }
}

function tankBattlePlayer(value: JsonObject | undefined): TankBattlePlayerState {
  const player = value as unknown as Partial<TankBattlePlayerState> | undefined;
  const items = player?.items as Partial<TankItems> | undefined;
  return {
    seat: player?.seat ?? -1,
    color: player?.color ?? "#fbbf24",
    items: {
      megaBlast: items?.megaBlast ?? 0,
      warhead: items?.warhead ?? 0,
      scope: items?.scope ?? 0,
      grenade: items?.grenade ?? 0,
      scatter: items?.scatter ?? 0
    }
  };
}

type ParsedMove =
  | { ok: true; dx: number }
  | { ok: false; code: string; message: string };

function parseMovePayload(payload: JsonObject): ParsedMove {
  const rawDx = payload.dx;
  if (typeof rawDx !== "number" || !Number.isFinite(rawDx) || rawDx === 0 || Math.abs(rawDx) > MAX_MOVE_STEP_PX) {
    return { ok: false, code: "invalid_action", message: `dx must be a non-zero number between -${MAX_MOVE_STEP_PX} and ${MAX_MOVE_STEP_PX}` };
  }
  return { ok: true, dx: Math.round(rawDx * 10) / 10 };
}

type ParsedFire =
  | { ok: true; angle: number; power: number; item: TankItemSelection; fuseSeconds: number }
  | { ok: false; code: string; message: string };

function parseFirePayload(payload: JsonObject): ParsedFire {
  if (typeof payload.angle !== "number" || !Number.isFinite(payload.angle) || payload.angle < 10 || payload.angle > 80) {
    return { ok: false, code: "invalid_action", message: "angle must be between 10 and 80 degrees" };
  }
  if (typeof payload.power !== "number" || !Number.isFinite(payload.power) || payload.power < 10 || payload.power > 100) {
    return { ok: false, code: "invalid_action", message: "power must be between 10 and 100" };
  }
  const rawItem = payload.item ?? "none";
  if (rawItem !== "none" && (typeof rawItem !== "string" || !validItems.has(rawItem as TankItem))) {
    return { ok: false, code: "invalid_action", message: "item is not supported" };
  }
  let fuseSeconds = GRENADE_FUSE_DEFAULT;
  if (payload.fuseSeconds !== undefined) {
    if (
      typeof payload.fuseSeconds !== "number" ||
      !Number.isInteger(payload.fuseSeconds) ||
      payload.fuseSeconds < GRENADE_FUSE_MIN ||
      payload.fuseSeconds > GRENADE_FUSE_MAX
    ) {
      return { ok: false, code: "invalid_action", message: `fuseSeconds must be an integer between ${GRENADE_FUSE_MIN} and ${GRENADE_FUSE_MAX}` };
    }
    fuseSeconds = payload.fuseSeconds;
  }
  return {
    ok: true,
    angle: Math.round(payload.angle * 10) / 10,
    power: Math.round(payload.power * 10) / 10,
    item: rawItem as TankItemSelection,
    fuseSeconds
  };
}

/**
 * Hands the turn to the next living tank after `afterPlayerId`, with fresh wind
 * and periodic balanced supply airdrops.
 */
function startNextTurn(
  stage: TankBattleStageState,
  players: PlayerSeat[],
  afterPlayerId: string,
  now: number
): { nextPlayerId: string | undefined; airdropEvent?: GameEvent } {
  const livingIds = new Set(stage.tanks.filter((tank) => tank.health > 0).map((tank) => tank.playerId));
  const afterIndex = Math.max(0, players.findIndex((player) => player.playerId === afterPlayerId));
  let nextPlayerId: string | undefined;
  for (let offset = 1; offset <= players.length; offset += 1) {
    const candidate = players[(afterIndex + offset) % players.length];
    if (candidate && livingIds.has(candidate.playerId)) {
      nextPlayerId = candidate.playerId;
      break;
    }
  }
  advanceTurnClock(stage);
  stage.turn = nextPlayerId ? { kind: "aiming", playerId: nextPlayerId, deadline: now + TURN_MS } : { kind: "idle" };

  let airdropEvent: GameEvent | undefined;
  if (nextPlayerId && stage.turnNumber % SUPPLY_DROP_INTERVAL_TURNS === 0) {
    const columns = resolveTerrainColumns(stage.terrain, stage.terrainColumns, stage.worldHeight);
    const existingCrates = stage.supplyCrates ?? [];
    const plan = selectAirdropPlan({
      columns,
      tanks: stage.tanks,
      existingCrates,
      rngState: stage.rngState,
      favoredSeat: stage.nextAirdropFavoredSeat ?? 0,
      terrainStep: stage.terrainStep,
      worldWidth: stage.worldWidth,
      worldHeight: stage.worldHeight
    });
    if (plan && plan.crates.length > 0) {
      stage.rngState = plan.rngState;
      stage.nextAirdropFavoredSeat = plan.nextFavoredSeat;
      let nextId = stage.nextCrateId ?? 1;
      const droppedCrates: SupplyCrate[] = plan.crates.map((drop) => ({
        id: nextId++,
        x: drop.x,
        y: drop.y,
        item: drop.item,
        spawnedTurn: stage.turnNumber
      }));
      stage.nextCrateId = nextId;
      stage.supplyCrates = [...existingCrates, ...droppedCrates];
      const airdropRecord: AirdropRecord = {
        id: stage.turnNumber,
        turnNumber: stage.turnNumber,
        direction: plan.direction,
        planeY: plan.planeY,
        crates: droppedCrates
      };
      stage.lastAirdrop = airdropRecord;
      airdropEvent = event("tankBattle.supplyDropped", "public", airdropRecord as unknown as JsonObject, now);
    }
  }

  return { nextPlayerId, ...(airdropEvent ? { airdropEvent } : {}) };
}

function advanceTurnClock(stage: TankBattleStageState): void {
  const randomWind = windFromState(stage.rngState);
  stage.rngState = randomWind.state;
  stage.wind = randomWind.wind;
  stage.turnNumber += 1;
}

function event(type: string, visibility: "public" | "private" | "system", payload: JsonObject, now: number): GameEvent {
  return { id: createGameEventId(), type, visibility, payload, createdAt: now };
}

function createBotAimUpdate(
  stage: TankBattleStageState,
  players: PlayerSeat[],
  shooterPlayerId: string,
  angle: number,
  power: number,
  trajectory: TrajectoryResult
): PendingShotResolution["botAimUpdate"] {
  const player = players.find((candidate) => candidate.playerId === shooterPlayerId);
  const shooter = stage.tanks.find((tank) => tank.playerId === shooterPlayerId);
  const target = stage.tanks.find((tank) => tank.playerId !== shooterPlayerId && tank.health > 0);
  const finalPoint = trajectory.impact ?? trajectory.trajectory[trajectory.trajectory.length - 1];
  if (player?.kind !== "bot" || !shooter || !target || !finalPoint) return undefined;

  const facing = tankFacing(shooter);
  const signedHorizontalError = Math.round((finalPoint.x - target.x) * facing * 10) / 10;
  const missDistance = Math.round(Math.hypot(finalPoint.x - target.x, finalPoint.y - (target.y - 8)) * 10) / 10;
  const previous = stage.botAimHistory?.[shooterPlayerId];
  const hit = trajectory.directHitPlayerId === target.playerId;
  const history: BotAimHistoryEntry = {
    targetPlayerId: target.playerId,
    shots: (previous?.shots ?? 0) + 1,
    outcome: hit ? "hit" : signedHorizontalError < 0 ? "undershoot" : "overshoot",
    signedHorizontalError: hit ? 0 : signedHorizontalError,
    missDistance: hit ? 0 : missDistance,
    angle,
    power
  };
  return { playerId: shooterPlayerId, history };
}

type BotAimProfile = {
  windAwareness: number;
  distanceError: [number, number];
  angleError: [number, number];
  powerError: [number, number];
  historyGain: number;
  historyCap: number;
  angles: number[];
  powers: number[];
};

const botAimProfiles: Record<BotDifficulty, BotAimProfile> = {
  low: {
    windAwareness: 0.05,
    distanceError: [75, 165],
    angleError: [6, 13],
    powerError: [5, 11],
    historyGain: 0.012,
    historyCap: 4,
    angles: [24, 36, 48, 60, 72],
    powers: [22, 34, 46, 58, 70, 82, 94]
  },
  medium: {
    windAwareness: 0.46,
    distanceError: [32, 78],
    angleError: [2.5, 6],
    powerError: [2.5, 6.5],
    historyGain: 0.026,
    historyCap: 7,
    angles: [20, 28, 36, 44, 52, 60, 68, 76],
    powers: [20, 28, 36, 44, 52, 60, 68, 76, 84, 92, 100]
  },
  high: {
    windAwareness: 0.82,
    distanceError: [12, 34],
    angleError: [0.8, 2.6],
    powerError: [1.2, 3.8],
    historyGain: 0.042,
    historyCap: 9,
    angles: [18, 23, 28, 33, 38, 43, 48, 53, 58, 63, 68, 73, 78],
    powers: [18, 24, 30, 36, 42, 48, 54, 60, 66, 72, 78, 84, 90, 96]
  }
};

function botAimingTurn(context: BotGameContext) {
  const stage = tankBattleStage(context.state.stageState);
  if (context.state.phase !== "active" || stage.turn.kind !== "aiming" || stage.turn.playerId !== context.player.playerId) {
    return null;
  }
  const shooter = stage.tanks.find((tank) => tank.playerId === context.player.playerId && tank.health > 0);
  const target = stage.tanks.find((tank) => tank.playerId !== context.player.playerId && tank.health > 0);
  return shooter && target ? { stage, shooter, target } : null;
}

function selectTankBattleBotAction(context: BotGameContext): GameAction | null {
  const turn = botAimingTurn(context);
  if (!turn) return null;
  const { shooter, target, stage } = turn;
  const columns = resolveTerrainColumns(stage.terrain, stage.terrainColumns, stage.worldHeight);
  const facing = tankFacing(shooter);
  const profile = botAimProfiles[context.difficulty];
  const noiseSeed = hashSeed(`${stage.terrainSeed}:${stage.turnNumber}:${shooter.playerId}:${context.difficulty}:aim`);
  const distanceError = stableSignedBotNoise(noiseSeed, "distance", profile.distanceError);
  const estimatedTarget = {
    x: target.x + facing * distanceError,
    y: target.y - 8
  };
  const modeledWind = stage.wind * profile.windAwareness;
  const perceivedWind = Math.abs(modeledWind) < 1 ? 0 : modeledWind;
  let best: { angle: number; power: number; score: number } | undefined;
  for (const angle of profile.angles) {
    for (const power of profile.powers) {
      const result = simulateTrajectory({
        start: { x: shooter.x + facing * 19, y: shooter.y - 20 },
        facing,
        angle,
        power,
        gravity: stage.gravity,
        wind: perceivedWind,
        terrain: stage.terrain,
        terrainColumns: columns,
        tanks: stage.tanks,
        crates: stage.supplyCrates ?? [],
        shooterPlayerId: shooter.playerId
      });
      const finalPoint = result.impact ?? result.trajectory[result.trajectory.length - 1];
      if (!finalPoint) continue;
      const score = Math.hypot(finalPoint.x - estimatedTarget.x, finalPoint.y - estimatedTarget.y);
      if (!best || score < best.score) best = { angle, power, score };
    }
  }
  if (!best) return null;
  const history = stage.botAimHistory?.[shooter.playerId];
  const historyCorrection = history?.targetPlayerId === target.playerId && history.outcome !== "hit"
    ? clamp(-history.signedHorizontalError * profile.historyGain, -profile.historyCap, profile.historyCap)
    : 0;
  const angleNoise = stableSignedBotNoise(noiseSeed, "angle", profile.angleError);
  const powerNoise = stableSignedBotNoise(noiseSeed, "power", profile.powerError);
  return {
    type: "fire",
    payload: {
      angle: Math.round(clamp(best.angle + angleNoise, 10, 80) * 10) / 10,
      power: Math.round(clamp(best.power + powerNoise + historyCorrection, 10, 100) * 10) / 10,
      item: "none"
    }
  };
}

function stableSignedBotNoise(seed: number, label: string, range: [number, number]): number {
  const random = nextRandom(hashSeed(`${seed}:${label}`)).value;
  const sign = random < 0.5 ? -1 : 1;
  const normalized = random < 0.5 ? random * 2 : (random - 0.5) * 2;
  return sign * (range[0] + (range[1] - range[0]) * normalized);
}
