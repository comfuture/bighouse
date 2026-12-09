import { cloneState, type ClientGameAction, type RoomState } from "@bighouse/game-sdk/server";
import { describe, expect, it } from "vitest";
import {
  carveAndSettleTerrain,
  carveTerrainColumns,
  findSupportSurfaceY,
  generateTerrain,
  generateTerrainColumns,
  itemStats,
  selectAirdropPlan,
  simulateGrenadeTrajectory,
  simulateScatterTrajectory,
  simulateTrajectory,
  tankFacing,
  terrainHeightAt,
  terrainTopHeights
} from "../src/physics";
import { tankBattleDefinition, tankBattleStage } from "../src/server";
import {
  SCATTER_SUB_COUNT,
  SUPPLY_DROP_INTERVAL_TURNS,
  TERRAIN_STEP,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type TankBattlePlayerState,
  type TankBattleStageState,
  type TerrainColumn
} from "../src/types";

/** Deadline of the turn in progress (aiming or resolving). */
function deadlineOf(stage: TankBattleStageState): number {
  if (stage.turn.kind !== "aiming" && stage.turn.kind !== "resolving") throw new Error(`no deadline while ${stage.turn.kind}`);
  return stage.turn.deadline;
}

/** The shot outcome waiting to be applied when the replay timer fires. */
function resolutionOf(stage: TankBattleStageState) {
  if (stage.turn.kind !== "resolving") throw new Error(`no pending shot while ${stage.turn.kind}`);
  return stage.turn.resolution;
}

function baseState(): RoomState {
  return {
    room: {
      roomId: "room_tank_unit",
      gameId: "tank-battle",
      mode: "default",
      minPlayers: 2,
      maxPlayers: 2,
      config: { seed: "fixed-test-seed" },
      createdAt: 1,
      hostPlayerId: "p1"
    },
    phase: "active",
    version: 2,
    players: [
      { playerId: "p1", displayName: "Alpha", seat: 0, connected: true, ready: true, joinedAt: 1 },
      { playerId: "p2", displayName: "Bravo", seat: 1, connected: true, ready: true, joinedAt: 1 }
    ],
    stageState: {},
    playerStates: {},
    updatedAt: 1
  };
}

function startedState(now = 100): RoomState {
  const state = baseState();
  state.stageState = tankBattleDefinition.initialStageState({ room: state.room, players: state.players, now });
  for (const player of state.players) {
    state.playerStates[player.playerId] = tankBattleDefinition.initialPlayerState(player, { room: state.room, now });
  }
  return state;
}

function action(playerId = "p1", payload: Record<string, unknown> = { angle: 45, power: 55, item: "none" }): ClientGameAction {
  return {
    playerId,
    clientActionId: `shot-${playerId}`,
    expectedVersion: 2,
    type: "fire",
    payload
  };
}

function flatTerrainShotState(targetOffsetFromImpact: number): RoomState {
  const state = startedState();
  const stage = tankBattleStage(state.stageState);
  stage.terrain = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => 540);
  stage.wind = 0;
  stage.tanks[0] = { ...stage.tanks[0]!, x: 200, y: 530 };
  const shooter = stage.tanks[0]!;
  const facing = tankFacing(shooter);
  const preview = simulateTrajectory({
    start: { x: shooter.x + facing * 19, y: shooter.y - 20 },
    facing,
    angle: 45,
    power: 25,
    gravity: stage.gravity,
    wind: stage.wind,
    terrain: stage.terrain,
    tanks: [shooter],
    shooterPlayerId: shooter.playerId
  });
  if (!preview.impact) throw new Error("flat terrain test shot must impact");
  stage.tanks[1] = { ...stage.tanks[1]!, x: preview.impact.x + targetOffsetFromImpact, y: 530 };
  state.stageState = stage as unknown as Record<string, unknown>;
  return state;
}

function botState(wind: number): RoomState {
  const state = startedState();
  state.players[0] = { ...state.players[0]!, kind: "bot", botDifficulty: "medium" };
  const stage = tankBattleStage(state.stageState);
  stage.terrainSeed = 246_810;
  stage.terrain = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => 540);
  stage.wind = wind;
  stage.tanks[0] = { ...stage.tanks[0]!, x: 180, y: 530 };
  stage.tanks[1] = { ...stage.tanks[1]!, x: 800, y: 530 };
  state.stageState = stage as unknown as Record<string, unknown>;
  return state;
}

function selectBotPayload(state: RoomState, difficulty: "low" | "medium" | "high"): { angle: number; power: number; item: string } {
  const selected = tankBattleDefinition.selectBotAction!({
    state,
    now: 500,
    player: state.players[0]!,
    difficulty
  });
  if (!selected) throw new Error("bot test state must produce an action");
  return selected.payload as { angle: number; power: number; item: string };
}

describe("tank battle setup and visibility", () => {
  it("creates deterministic random terrain, wind, tanks, and private items", () => {
    const first = startedState();
    const second = startedState();
    const stage = tankBattleStage(first.stageState);

    expect(first.stageState).toEqual(second.stageState);
    expect(stage.terrain).toHaveLength(WORLD_WIDTH / TERRAIN_STEP + 1);
    expect(stage.wind).toBeGreaterThanOrEqual(-12);
    expect(stage.wind).toBeLessThanOrEqual(12);
    expect(stage.tanks).toHaveLength(2);
    expect(stage.tanks[0]!.x).toBeLessThan(stage.tanks[1]!.x);
    expect(stage.tanks[0]!.y).toBeCloseTo(terrainHeightAt(stage.terrain, stage.tanks[0]!.x) - 10, 2);
    expect(first.playerStates.p1).toMatchObject({ items: { megaBlast: 2, warhead: 2, scope: 2 } });
  });

  it("handles the empty pre-game initialization used by RoomDO", () => {
    const state = baseState();
    const stage = tankBattleStage(tankBattleDefinition.initialStageState({ room: state.room, players: [], now: 100 }));
    expect(stage.tanks).toEqual([]);
    expect(stage.turn).toEqual({ kind: "idle" });
    expect(stage.terrain.length).toBeGreaterThan(100);
  });

  it("exposes the battlefield and item counts without leaking internal rng state", () => {
    const state = startedState();
    const publicView = tankBattleDefinition.getPublicView({ state, now: 100 });
    const privateView = tankBattleDefinition.getPrivateView({ state, now: 100 }, "p1");
    expect(publicView).toMatchObject({
      currentPlayerId: "p1",
      gravity: 58,
      players: [{ playerId: "p1", displayName: "Alpha" }, { playerId: "p2", displayName: "Bravo" }]
    });
    expect(JSON.stringify(publicView)).not.toContain("rngState");
    expect(privateView).toMatchObject({ seat: 0, items: { megaBlast: 2, warhead: 2, scope: 2 } });
    expect(privateView).not.toHaveProperty("p2");
  });
});

describe("tank battle validation and transitions", () => {
  it("accepts a valid shot without mutating during validation", () => {
    const state = startedState();
    const before = cloneState(state);
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action())).toEqual({ ok: true });
    expect(state).toEqual(before);
  });

  it("rejects unsupported actions, invalid turns, non-finite values, bounds, and unavailable items", () => {
    const state = startedState();
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, { ...action(), type: "move" })).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p2"))).toMatchObject({ ok: false, code: "invalid_turn" });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: Number.NaN, power: 50 }))).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 81, power: 50 }))).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 101 }))).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
    (state.playerStates.p1 as unknown as TankBattlePlayerState).items.scope = 0;
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 50, item: "scope" }))).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
  });

  it("keeps authoritative terrain and tank state unchanged until the replay timer resolves the shot", () => {
    const state = startedState();
    const beforeStage = tankBattleStage(state.stageState);
    const terrainBefore = [...beforeStage.terrain];
    const tanksBefore = beforeStage.tanks.map((tank) => ({ ...tank }));
    const result = tankBattleDefinition.applyAction({ state: cloneState(state), now: 300 }, action("p1", { angle: 48, power: 52, item: "scope" }));
    const stage = tankBattleStage(result.state.stageState);
    const player = result.state.playerStates.p1 as unknown as TankBattlePlayerState;

    expect(stage.turn).toMatchObject({ kind: "resolving", shooterPlayerId: "p1" });
    expect(stage.turnNumber).toBe(1);
    expect(stage.lastShot).toMatchObject({ resolved: false, shooterPlayerId: "p1", angle: 48, power: 52, item: "scope", damage: [] });
    expect(stage.lastShot!.trajectory.length).toBeGreaterThan(2);
    expect(stage.terrain).toEqual(terrainBefore);
    expect(stage.tanks).toEqual(tanksBefore);
    expect(player.items.scope).toBe(1);
    expect(result.events.map((entry) => [entry.type, entry.visibility])).toEqual(expect.arrayContaining([
      ["tankBattle.shotFired", "public"],
      ["tankBattle.itemUsed", "public"]
    ]));
    expect(result.events.map((entry) => entry.type)).not.toEqual(expect.arrayContaining([
      "tankBattle.shotResolved",
      "tankBattle.terrainChanged",
      "tankBattle.tankDamaged",
      "tankBattle.gameWon"
    ]));
    expect(result.events.find((entry) => entry.type === "tankBattle.itemUsed")?.payload).toMatchObject({ playerId: "p1", item: "scope" });
    // The pending outcome (future terrain and health) must not reach clients before the replay ends.
    const resolvingView = tankBattleDefinition.getPublicView({ state: result.state, now: 301 });
    expect(resolvingView).not.toHaveProperty("turn");
    expect(JSON.stringify(resolvingView)).not.toContain("resolution");
    expect(resolvingView).toMatchObject({ turnPhase: "resolving", currentPlayerId: "p1" });
    expect(tankBattleDefinition.validateAction({ state: result.state, now: 301 }, action())).toMatchObject({
      ok: false,
      code: "shot_resolving"
    });

    const deadline = deadlineOf(stage);
    const staleState = cloneState(result.state);
    const staleSnapshot = cloneState(staleState);
    const stale = tankBattleDefinition.applyTimer!({ state: staleState, now: deadline }, {
      id: "stale-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 0 }
    });
    expect(stale.events).toEqual([]);
    expect(stale.state).toEqual(staleSnapshot);

    const earlyState = cloneState(result.state);
    const earlySnapshot = cloneState(earlyState);
    const early = tankBattleDefinition.applyTimer!({ state: earlyState, now: deadline - 1 }, {
      id: "early-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    expect(early.events).toEqual([]);
    expect(early.state).toEqual(earlySnapshot);

    const advanced = tankBattleDefinition.applyTimer!({ state: result.state, now: deadline }, {
      id: "resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    const nextStage = tankBattleStage(advanced.state.stageState);
    expect(nextStage.turn).toMatchObject({ kind: "aiming", playerId: "p2" });
    expect(nextStage.turnNumber).toBe(2);
    expect(nextStage.lastShot).toMatchObject({ resolved: true });
    expect(advanced.events.map((entry) => entry.type)).toEqual(expect.arrayContaining([
      "tankBattle.shotResolved",
      "tankBattle.turnChanged"
    ]));
  });

  it("delays lethal damage, terrain destruction, and the finished result until the replay timer", () => {
    const state = startedState();
    const stage = tankBattleStage(state.stageState);
    stage.terrain = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => 540);
    stage.wind = 0;
    stage.tanks[0] = { ...stage.tanks[0]!, x: 200, y: 530 };
    stage.tanks[1] = { ...stage.tanks[1]!, x: 260, y: 530, health: 50 };
    state.stageState = stage as unknown as Record<string, unknown>;
    const terrainBefore = [...stage.terrain];
    const tanksBefore = stage.tanks.map((tank) => ({ ...tank }));

    const fired = tankBattleDefinition.applyAction(
      { state, now: 400 },
      action("p1", { angle: 10, power: 10, item: "warhead" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    expect(fired.state.phase).toBe("active");
    expect(resolving.turn.kind).toBe("resolving");
    expect(resolving.terrain).toEqual(terrainBefore);
    expect(resolving.tanks).toEqual(tanksBefore);
    expect(resolving.lastShot).toMatchObject({ resolved: false, damage: [] });
    expect(fired.events.map((entry) => entry.type)).not.toEqual(expect.arrayContaining([
      "tankBattle.terrainChanged",
      "tankBattle.tankDamaged",
      "tankBattle.gameWon"
    ]));

    const deadline = deadlineOf(resolving);
    const result = tankBattleDefinition.applyTimer!({ state: fired.state, now: deadline }, {
      id: "lethal-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    const finished = tankBattleStage(result.state.stageState);
    expect(result.state.phase).toBe("finished");
    expect(finished.terrain).not.toEqual(terrainBefore);
    expect(finished.tanks.find((tank) => tank.playerId === "p2")?.health).toBe(0);
    expect(finished.lastShot?.resolved).toBe(true);
    expect(finished.lastShot?.damage).toContainEqual(expect.objectContaining({ playerId: "p2", remainingHealth: 0 }));
    const lethalDamage = finished.lastShot!.damage.find((entry) => entry.playerId === "p2")!;
    expect(lethalDamage).toMatchObject({
      directHitDamage: 50,
      blastDamage: 0,
      particleDamage: 0,
      fallDamage: 0,
      totalDamage: 50
    });
    expect(lethalDamage.totalDamage).toBe(
      lethalDamage.directHitDamage + lethalDamage.blastDamage + lethalDamage.particleDamage + lethalDamage.fallDamage
    );
    expect(finished.turn).toEqual({ kind: "finished", result: "win", winnerPlayerId: "p1" });
    expect(tankBattleDefinition.nextTimers({ state: result.state, now: deadline })).toEqual([]);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: "tankBattle.gameWon",
      visibility: "system",
      payload: { winnerPlayerId: "p1" }
    }));
    expect(result.events.map((entry) => entry.type)).toEqual(expect.arrayContaining([
      "tankBattle.shotResolved",
      "tankBattle.terrainChanged",
      "tankBattle.tankDamaged",
      "tankBattle.gameWon"
    ]));
    expect(tankBattleDefinition.validateAction({ state: result.state, now: deadline + 1 }, action())).toMatchObject({ ok: false, code: "invalid_action" });
  });

  it("applies deterministic terrain-fragment splash outside the blast radius only after resolution", () => {
    const state = flatTerrainShotState(60);
    const beforeHealth = tankBattleStage(state.stageState).tanks[1]!.health;
    const fired = tankBattleDefinition.applyAction(
      { state, now: 600 },
      action("p1", { angle: 45, power: 25, item: "none" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    const pendingDamage = resolutionOf(resolving).damage.find((entry) => entry.playerId === "p2")!;

    expect(resolving.tanks[1]!.health).toBe(beforeHealth);
    expect(resolving.lastShot?.damage).toEqual([]);
    expect(pendingDamage).toMatchObject({
      directHitDamage: 0,
      blastDamage: 0,
      fallDamage: 0,
      particleSplashRadius: 102
    });
    expect(pendingDamage.impactDistance).toBeGreaterThan(44);
    expect(pendingDamage.particleDamage).toBeGreaterThan(0);
    expect(pendingDamage.particleHits).toBeGreaterThan(0);
    expect(pendingDamage.totalDamage).toBe(pendingDamage.particleDamage);
    const repeated = tankBattleDefinition.applyAction(
      { state: flatTerrainShotState(60), now: 600 },
      action("p1", { angle: 45, power: 25, item: "none" })
    );
    expect(resolutionOf(tankBattleStage(repeated.state.stageState)).damage.find((entry) => entry.playerId === "p2"))
      .toEqual(pendingDamage);

    const deadline = deadlineOf(resolving);
    const resolved = tankBattleDefinition.applyTimer!({ state: fired.state, now: deadline }, {
      id: "particle-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    const resolvedStage = tankBattleStage(resolved.state.stageState);
    expect(resolvedStage.tanks[1]!.health).toBe(beforeHealth - pendingDamage.totalDamage);
    expect(resolvedStage.lastShot?.damage).toContainEqual(pendingDamage);
  });

  it("does not apply fragment splash beyond the particle radius", () => {
    const state = flatTerrainShotState(150);
    const fired = tankBattleDefinition.applyAction(
      { state, now: 700 },
      action("p1", { angle: 45, power: 25, item: "none" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    expect(resolutionOf(resolving).damage.find((entry) => entry.playerId === "p2")).toBeUndefined();
    expect(resolutionOf(resolving).tanks[1]!.health).toBe(100);
  });

  it("advances the turn only for the current, due timeout", () => {
    const state = startedState(100);
    const stale = tankBattleDefinition.applyTimer!({ state: cloneState(state), now: 1_000 }, {
      id: "timeout",
      kind: "turn_timeout",
      runAt: 1_000,
      payload: { playerId: "p2" }
    });
    expect(stale.events).toEqual([]);

    const dueAt = deadlineOf(tankBattleStage(state.stageState));
    const due = tankBattleDefinition.applyTimer!({ state: cloneState(state), now: dueAt }, {
      id: "timeout",
      kind: "turn_timeout",
      runAt: dueAt,
      payload: { playerId: "p1", turnNumber: 1 }
    });
    expect(tankBattleStage(due.state.stageState).turn).toMatchObject({ kind: "aiming", playerId: "p2" });
    expect(due.events[0]).toMatchObject({ type: "tankBattle.turnTimedOut", visibility: "system" });
    expect(tankBattleDefinition.nextTimers({ state: due.state, now: dueAt })).toHaveLength(1);
  });
});

describe("tank battle bot aiming", () => {
  it("offers Clef the same distinct legal shot choices for every difficulty", () => {
    const state = botState(12);
    (state.playerStates.p1 as unknown as TankBattlePlayerState).items.warhead = 0;
    const context = { state, now: 500, player: state.players[0]! };
    const decision = tankBattleDefinition.getBotDecision!({ ...context, difficulty: "low" })!;
    expect(decision).toEqual(tankBattleDefinition.getBotDecision!({ ...context, difficulty: "high" }));
    expect(decision.state).toMatchObject({
      wind: 12,
      shooter: { x: 180, facing: 1 },
      target: { x: 800 },
      items: { warhead: 0 }
    });
    expect(decision.state).not.toHaveProperty("rngState");
    expect(decision.state).not.toHaveProperty("botAimHistory");
    const { choices } = decision;
    expect(choices.length).toBeGreaterThanOrEqual(3);
    expect(new Set(choices.map((choice) => JSON.stringify(choice))).size).toBe(choices.length);
    expect(new Set(choices.map((choice) => choice.payload.item))).toEqual(new Set(["none", "megaBlast", "grenade", "scatter"]));
    for (const choice of choices) {
      expect(tankBattleDefinition.validateAction(context, { ...action(), ...choice })).toEqual({ ok: true });
    }
  });

  it("does not ask Clef for a shot outside the acting tank's aiming turn", () => {
    const state = botState(0);
    const context = { state, now: 500, difficulty: "medium" as const };
    expect(tankBattleDefinition.getBotDecision!({ ...context, player: state.players[1]! })).toBeNull();
    tankBattleDefinition.applyAction(context, action());
    expect(tankBattleDefinition.getBotDecision!({ ...context, player: state.players[0]! })).toBeNull();
  });

  it("uses difficulty-specific deterministic estimation and mostly ignores wind on low", () => {
    const calm = botState(0);
    const strongWind = botState(12);
    const lowCalm = selectBotPayload(cloneState(calm), "low");
    const lowWind = selectBotPayload(cloneState(strongWind), "low");
    const medium = selectBotPayload(cloneState(strongWind), "medium");
    const high = selectBotPayload(cloneState(strongWind), "high");

    expect(lowWind).toEqual(lowCalm);
    expect(new Set([lowWind, medium, high].map((payload) => `${payload.angle}:${payload.power}`)).size).toBe(3);
    expect(selectBotPayload(cloneState(strongWind), "high")).toEqual(high);
  });

  it("corrects the next power from signed undershoot and overshoot history", () => {
    const withoutHistory = botState(6);
    const withHistory = cloneState(withoutHistory);
    const stage = tankBattleStage(withHistory.stageState);
    stage.botAimHistory = {
      p1: {
        targetPlayerId: "p2",
        shots: 1,
        outcome: "undershoot",
        signedHorizontalError: -180,
        missDistance: 190,
        angle: 44,
        power: 52
      }
    };
    withHistory.stageState = stage as unknown as Record<string, unknown>;

    const baseline = selectBotPayload(withoutHistory, "medium");
    const corrected = selectBotPayload(withHistory, "medium");
    expect(corrected.angle).toBe(baseline.angle);
    expect(corrected.power).toBeGreaterThan(baseline.power);

    const withOvershoot = cloneState(withoutHistory);
    const overshootStage = tankBattleStage(withOvershoot.stageState);
    overshootStage.botAimHistory = {
      p1: {
        ...stage.botAimHistory.p1!,
        outcome: "overshoot",
        signedHorizontalError: 180
      }
    };
    withOvershoot.stageState = overshootStage as unknown as Record<string, unknown>;
    const reduced = selectBotPayload(withOvershoot, "medium");
    expect(reduced.angle).toBe(baseline.angle);
    expect(reduced.power).toBeLessThan(baseline.power);
  });

  it("records bot trial results after resolution without exposing aim history publicly", () => {
    const state = botState(4);
    const fired = tankBattleDefinition.applyAction(
      { state, now: 800 },
      action("p1", { angle: 42, power: 48, item: "none" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    expect(resolving.botAimHistory?.p1).toBeUndefined();
    expect(resolutionOf(resolving).botAimUpdate).toMatchObject({ playerId: "p1" });
    expect(JSON.stringify(tankBattleDefinition.getPublicView({ state: fired.state, now: 801 }))).not.toContain("botAim");

    const deadline = deadlineOf(resolving);
    const resolved = tankBattleDefinition.applyTimer!({ state: fired.state, now: deadline }, {
      id: "bot-history-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    const resolvedStage = tankBattleStage(resolved.state.stageState);
    expect(resolvedStage.botAimHistory?.p1).toMatchObject({ targetPlayerId: "p2", shots: 1, angle: 42, power: 48 });
    expect(["hit", "undershoot", "overshoot"]).toContain(resolvedStage.botAimHistory?.p1?.outcome);
    expect(JSON.stringify(tankBattleDefinition.getPublicView({ state: resolved.state, now: deadline }))).not.toContain("botAim");
  });
});

describe("tank battle deterministic physics", () => {
  it("generates repeatable terrain and a crater that settles downward", () => {
    expect(generateTerrain(1234)).toEqual(generateTerrain(1234));
    expect(generateTerrain(1234)).not.toEqual(generateTerrain(5678));
    const flat = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => 420);
    const crater = carveAndSettleTerrain(flat, { x: 500, y: 420 }, 68);
    expect(terrainHeightAt(crater, 500)).toBeGreaterThan(terrainHeightAt(flat, 500));
    expect(Math.max(...crater)).toBeLessThan(WORLD_HEIGHT);
  });

  it("applies gravity and wind to a fixed-step server trajectory", () => {
    const terrain = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => 540);
    const calm = simulateTrajectory({
      start: { x: 100, y: 500 },
      facing: 1,
      angle: 45,
      power: 50,
      gravity: 58,
      wind: 0,
      terrain,
      tanks: [],
      shooterPlayerId: "p1"
    });
    const windy = simulateTrajectory({
      start: { x: 100, y: 500 },
      facing: 1,
      angle: 45,
      power: 50,
      gravity: 58,
      wind: 10,
      terrain,
      tanks: [],
      shooterPlayerId: "p1"
    });
    expect(calm.result).toBe("impact");
    expect(windy.result).toBe("impact");
    expect(windy.impact!.x).toBeGreaterThan(calm.impact!.x);
  });
});

describe("tank battle 2D terrain, movement, new weapons, and supply airdrops", () => {
  it("generates cliffs (abyss edges) and underground hollow caverns deterministically", () => {
    const first = generateTerrainColumns(98765);
    const second = generateTerrainColumns(98765);
    expect(first).toEqual(second);
    expect(first).not.toEqual(generateTerrainColumns(12345));

    // Left and right outer edges drop into a bottomless cliff abyss
    expect(first[0]).toEqual([]);
    expect(first[first.length - 1]).toEqual([]);

    // Underground hollow caverns exist beneath ground (columns with >= 2 vertical solid spans)
    const cavernColumns = first.filter((col) => col.length >= 2);
    expect(cavernColumns.length).toBeGreaterThan(10);
  });

  it("allows moving left/right within turn time limit, updates facing, and collects supply crates", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    const flatCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => [[400, WORLD_HEIGHT]]);
    stage.terrainColumns = flatCols;
    stage.terrain = terrainTopHeights(flatCols);
    stage.tanks[0] = { ...stage.tanks[0]!, x: 200, y: 390, facing: 1 };
    stage.supplyCrates = [{ id: 1, x: 224, y: 388, item: "grenade", spawnedTurn: 1 }];
    state.stageState = stage as unknown as Record<string, unknown>;

    const moveRight: ClientGameAction = {
      playerId: "p1",
      clientActionId: "move-right-1",
      expectedVersion: 2,
      type: "move",
      payload: { dx: 24 }
    };
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, moveRight)).toEqual({ ok: true });
    // Reject move after turn deadline expires
    expect(tankBattleDefinition.validateAction({ state, now: deadlineOf(stage) + 1 }, moveRight)).toMatchObject({
      ok: false,
      code: "invalid_action"
    });
    // Reject excessive step size
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, { ...moveRight, payload: { dx: 120 } })).toMatchObject({
      ok: false,
      code: "invalid_action"
    });

    const moved = tankBattleDefinition.applyAction({ state: cloneState(state), now: 200 }, moveRight);
    const nextStage = tankBattleStage(moved.state.stageState);
    const p1State = moved.state.playerStates.p1 as unknown as TankBattlePlayerState;
    expect(nextStage.tanks[0]!.x).toBe(224);
    expect(nextStage.tanks[0]!.facing).toBe(1);
    // Moving does not end the aiming turn or reset deadline
    expect(nextStage.turn).toEqual(stage.turn);
    // Crate was picked up and incremented grenade count
    expect(nextStage.supplyCrates).toEqual([]);
    expect(p1State.items.grenade).toBe(3);
    expect(moved.events.map((e) => e.type)).toEqual(expect.arrayContaining([
      "tankBattle.tankMoved",
      "tankBattle.supplyCollected"
    ]));

    // Moving left flips facing to -1
    const moveLeft = tankBattleDefinition.applyAction(
      { state: moved.state, now: 250 },
      { ...moveRight, clientActionId: "move-left-1", payload: { dx: -20 } }
    );
    const afterLeft = tankBattleStage(moveLeft.state.stageState);
    expect(afterLeft.tanks[0]!.x).toBe(204);
    expect(afterLeft.tanks[0]!.facing).toBe(-1);
  });

  it("deals fall damage when dropping onto an underground cave floor and instant defeat on falling into an abyss cliff", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    // Columns: x < 160 is bottomless cliff []; x in [160..240] has top crust [300,340] + cave + floor [460,600]; x > 240 has floor [460,600]
    const cols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x < 160) return [];
      if (x <= 240) return [[300, 340], [460, WORLD_HEIGHT]];
      return [[460, WORLD_HEIGHT]];
    });
    stage.terrainColumns = cols;
    stage.terrain = terrainTopHeights(cols);
    stage.tanks[0] = { ...stage.tanks[0]!, x: 236, y: 290, health: 100 };
    stage.tanks[1] = { ...stage.tanks[1]!, x: 600, y: 450, health: 100 };
    state.stageState = stage as unknown as Record<string, unknown>;

    // Stepping right off the upper crust drops 160px onto the lower floor -> lands alive with fall damage
    const caveDrop = tankBattleDefinition.applyAction(
      { state: cloneState(state), now: 200 },
      { playerId: "p1", clientActionId: "drop-cave", expectedVersion: 2, type: "move", payload: { dx: 16 } }
    );
    const afterCaveDrop = tankBattleStage(caveDrop.state.stageState);
    expect(caveDrop.state.phase).toBe("active");
    expect(afterCaveDrop.tanks[0]!.y).toBeCloseTo(450, 1);
    expect(afterCaveDrop.tanks[0]!.health).toBeLessThan(100);
    expect(afterCaveDrop.tanks[0]!.health).toBeGreaterThan(0);

    // Stepping left off the outer cliff edge -> instant defeat (health=0, opponent wins)
    stage.tanks[0] = { ...stage.tanks[0]!, x: 164, y: 290, health: 100 };
    state.stageState = stage as unknown as Record<string, unknown>;
    const cliffFall = tankBattleDefinition.applyAction(
      { state: cloneState(state), now: 200 },
      { playerId: "p1", clientActionId: "drop-cliff", expectedVersion: 2, type: "move", payload: { dx: -16 } }
    );
    const afterCliff = tankBattleStage(cliffFall.state.stageState);
    expect(cliffFall.state.phase).toBe("finished");
    expect(afterCliff.tanks[0]!.health).toBe(0);
    expect(afterCliff.turn).toEqual({ kind: "finished", result: "win", winnerPlayerId: "p2" });
  });

  it("blocks movement at unclimbable walls instead of treating them as abysses or teleporting into caverns", () => {
    // Case 1: solid steep wall [350, 600] right next to ground at y=400
    const wallState = startedState(100);
    const wallStage = tankBattleStage(wallState.stageState);
    const wallCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x >= 208) return [[350, WORLD_HEIGHT]];
      return [[400, WORLD_HEIGHT]];
    });
    wallStage.terrainColumns = wallCols;
    wallStage.terrain = terrainTopHeights(wallCols);
    wallStage.tanks[0] = { ...wallStage.tanks[0]!, x: 200, y: 390, health: 100 };
    wallState.stageState = wallStage as unknown as Record<string, unknown>;

    const hitWall = tankBattleDefinition.applyAction(
      { state: cloneState(wallState), now: 200 },
      { playerId: "p1", clientActionId: "hit-solid-wall", expectedVersion: 2, type: "move", payload: { dx: 20 } }
    );
    const afterWall = tankBattleStage(hitWall.state.stageState);
    expect(hitWall.state.phase).toBe("active");
    expect(afterWall.tanks[0]!.health).toBe(100);
    expect(afterWall.tanks[0]!.x).toBe(200);
    expect(afterWall.tanks[0]!.y).toBe(390);

    // Case 2: steep wall above an underground cavern [[350, 420], [500, 600]] must block instead of teleporting down
    const cavernWallCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x >= 208) return [[350, 420], [500, WORLD_HEIGHT]];
      return [[400, WORLD_HEIGHT]];
    });
    wallStage.terrainColumns = cavernWallCols;
    wallStage.terrain = terrainTopHeights(cavernWallCols);
    wallStage.tanks[0] = { ...wallStage.tanks[0]!, x: 200, y: 390, health: 100 };
    wallState.stageState = wallStage as unknown as Record<string, unknown>;

    const hitCavernWall = tankBattleDefinition.applyAction(
      { state: cloneState(wallState), now: 200 },
      { playerId: "p1", clientActionId: "hit-cavern-wall", expectedVersion: 2, type: "move", payload: { dx: 20 } }
    );
    const afterCavernWall = tankBattleStage(hitCavernWall.state.stageState);
    expect(hitCavernWall.state.phase).toBe("active");
    expect(afterCavernWall.tanks[0]!.health).toBe(100);
    expect(afterCavernWall.tanks[0]!.x).toBe(200);
    expect(afterCavernWall.tanks[0]!.y).toBe(390);

    // Case 3: thin cavern ceiling [367, 370] above climbable step [390, 600] must block entry
    // across the full headroom interval [366, 390] so the tank never gets stuck inside the ceiling
    const thinCeilingCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x >= 208) return [[367, 370], [390, WORLD_HEIGHT]];
      return [[400, WORLD_HEIGHT]];
    });
    wallStage.terrainColumns = thinCeilingCols;
    wallStage.terrain = terrainTopHeights(thinCeilingCols);
    wallStage.tanks[0] = { ...wallStage.tanks[0]!, x: 200, y: 390, health: 100 };
    wallState.stageState = wallStage as unknown as Record<string, unknown>;

    const hitThinCeiling = tankBattleDefinition.applyAction(
      { state: cloneState(wallState), now: 200 },
      { playerId: "p1", clientActionId: "hit-thin-ceiling", expectedVersion: 2, type: "move", payload: { dx: 20 } }
    );
    const afterThinCeiling = tankBattleStage(hitThinCeiling.state.stageState);
    const stoppedX = afterThinCeiling.tanks[0]!.x;
    expect(stoppedX).toBeLessThan(208);
    expect(afterThinCeiling.tanks[0]!.y).toBeGreaterThan(380);

    // And the tank remains free to back out to the left
    const backOut = tankBattleDefinition.applyAction(
      { state: cloneState(hitThinCeiling.state), now: 250 },
      { playerId: "p1", clientActionId: "back-out-ceiling", expectedVersion: 3, type: "move", payload: { dx: -16 } }
    );
    expect(tankBattleStage(backOut.state.stageState).tanks[0]!.x).toBeLessThan(stoppedX);
  });

  it("drops a tank into an underground cave or abyss when a blast breaks through the crust underneath", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    // Thin breakable bridge over bottomless abyss at x=260
    const cols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x >= 220 && x <= 310) return [[420, 444]];
      return [[420, WORLD_HEIGHT]];
    });
    stage.terrainColumns = cols;
    stage.terrain = terrainTopHeights(cols);
    stage.wind = 0;
    stage.tanks[0] = { ...stage.tanks[0]!, x: 160, y: 410, health: 100 };
    stage.tanks[1] = { ...stage.tanks[1]!, x: 260, y: 410, health: 100 };
    state.stageState = stage as unknown as Record<string, unknown>;

    // Carve directly beneath p2 with megaBlast
    const carved = carveTerrainColumns(cols, { x: 260, y: 425 }, 68);
    expect(findSupportSurfaceY(carved, 260, 420)).toBeNull();
  });

  it("supports timed bouncing grenades with configurable 1..5s fuse and metallic bounce events", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    const flatCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => [[460, WORLD_HEIGHT]]);
    stage.terrainColumns = flatCols;
    stage.terrain = terrainTopHeights(flatCols);
    stage.wind = 0;
    stage.tanks[0] = { ...stage.tanks[0]!, x: 180, y: 450, facing: 1 };
    state.stageState = stage as unknown as Record<string, unknown>;

    // Fuse bounds validation (1..5 integer)
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 40, item: "grenade", fuseSeconds: 0 }))).toMatchObject({ ok: false, code: "invalid_action" });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 40, item: "grenade", fuseSeconds: 6 }))).toMatchObject({ ok: false, code: "invalid_action" });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 40, item: "grenade", fuseSeconds: 2.5 }))).toMatchObject({ ok: false, code: "invalid_action" });
    expect(tankBattleDefinition.validateAction({ state, now: 200 }, action("p1", { angle: 45, power: 40, item: "grenade", fuseSeconds: 4 }))).toEqual({ ok: true });

    const sim = simulateGrenadeTrajectory({
      start: { x: 199, y: 430 },
      facing: 1,
      angle: 50,
      power: 45,
      gravity: stage.gravity,
      wind: 0,
      terrain: stage.terrain,
      terrainColumns: flatCols,
      tanks: stage.tanks,
      shooterPlayerId: "p1",
      fuseSeconds: 4
    });
    expect(sim.result).toBe("impact");
    expect(sim.fuseSeconds).toBe(4);
    expect(sim.fuseDurationMs).toBe(4000);
    expect(sim.bounces.length).toBeGreaterThanOrEqual(1);
    // Lands and bounces quickly (~1.5-2.0s) like a cannon shell so 2-5s fuses have tactical bounce/roll time
    expect(sim.bounces[0]!.tMs).toBeLessThan(2_200);

    const fired = tankBattleDefinition.applyAction(
      { state: cloneState(state), now: 300 },
      action("p1", { angle: 50, power: 35, item: "grenade", fuseSeconds: 4 })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    const p1 = fired.state.playerStates.p1 as unknown as TankBattlePlayerState;
    expect(p1.items.grenade).toBe(1);
    expect(resolving.lastShot).toMatchObject({ item: "grenade", fuseSeconds: 4, fuseDurationMs: 4000 });
    expect(resolving.lastShot!.bounces!.length).toBeGreaterThanOrEqual(1);
    expect(resolving.lastShot!.replayDurationMs).toBeGreaterThanOrEqual(4_900);
  });

  it("splits scatter missiles into 5 weaker mini-missiles with smaller craters", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    const flatCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => [[480, WORLD_HEIGHT]]);
    stage.terrainColumns = flatCols;
    stage.terrain = terrainTopHeights(flatCols);
    stage.wind = 0;
    stage.tanks[0] = { ...stage.tanks[0]!, x: 160, y: 470, facing: 1 };
    state.stageState = stage as unknown as Record<string, unknown>;

    const standardStats = itemStats("none");
    const scatterStats = itemStats("scatter");
    expect(scatterStats.maxDamage).toBeLessThan(standardStats.maxDamage);
    expect(scatterStats.explosionRadius).toBeLessThan(standardStats.explosionRadius);

    const sim = simulateScatterTrajectory({
      start: { x: 179, y: 450 },
      facing: 1,
      angle: 55,
      power: 42,
      gravity: stage.gravity,
      wind: 0,
      terrain: stage.terrain,
      terrainColumns: flatCols,
      tanks: stage.tanks,
      shooterPlayerId: "p1"
    });
    expect(sim.splitPoint).toBeDefined();
    expect(sim.subShots).toHaveLength(SCATTER_SUB_COUNT);
    const impactXs = sim.subShots.filter((s) => s.impact).map((s) => s.impact!.x);
    expect(impactXs.length).toBe(SCATTER_SUB_COUNT);
    // The 5 sub-missiles spread across a wide horizontal area
    expect(Math.max(...impactXs) - Math.min(...impactXs)).toBeGreaterThan(80);

    const fired = tankBattleDefinition.applyAction(
      { state: cloneState(state), now: 300 },
      action("p1", { angle: 55, power: 42, item: "scatter" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    const p1 = fired.state.playerStates.p1 as unknown as TankBattlePlayerState;
    expect(p1.items.scatter).toBe(1);
    expect(resolving.lastShot?.subShots).toHaveLength(SCATTER_SUB_COUNT);
    expect(resolving.lastShot?.splitPoint).toBeDefined();
  });

  it("drops balanced supply crates every few turns and avoids abysses and carved holes", () => {
    // Build terrain with huge abyss in the middle and deep carved hole at x=300; only safe ground around x=200..260 & x=740..800
    const cols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, (_, i) => {
      const x = i * TERRAIN_STEP;
      if (x < 80 || x > 920) return [];
      if (x >= 400 && x <= 600) return []; // central abyss
      if (x >= 296 && x <= 320) return [[560, WORLD_HEIGHT]]; // deep carved pit
      return [[400, WORLD_HEIGHT]];
    });
    const tanks = [
      { playerId: "p1", displayName: "A", seat: 0, color: "#49b6ff", x: 130, y: 390, health: 100, maxHealth: 100 },
      { playerId: "p2", displayName: "B", seat: 1, color: "#ff6b5f", x: 870, y: 390, health: 100, maxHealth: 100 }
    ];

    const plan = selectAirdropPlan({
      columns: cols,
      tanks,
      existingCrates: [],
      rngState: 4242,
      favoredSeat: 0
    });
    expect(plan).not.toBeNull();
    expect(plan!.crates.length).toBeGreaterThanOrEqual(1);
    for (const drop of plan!.crates) {
      // Never lands in the central abyss or the carved pit
      expect(drop.x < 384 || drop.x > 616).toBe(true);
      expect(drop.x < 280 || drop.x > 336).toBe(true);
      const support = findSupportSurfaceY(cols, drop.x, drop.y + 12);
      expect(support).not.toBeNull();
    }

    // End-to-end turn cadence check: advance to SUPPLY_DROP_INTERVAL_TURNS via turn timeouts
    let state = startedState(100);
    let droppedEvents = 0;
    for (let step = 1; step < SUPPLY_DROP_INTERVAL_TURNS; step += 1) {
      const stage = tankBattleStage(state.stageState);
      if (stage.turn.kind !== "aiming") throw new Error("expected aiming turn");
      const dueAt = stage.turn.deadline;
      const advanced = tankBattleDefinition.applyTimer!({ state, now: dueAt }, {
        id: `timeout-${step}`,
        kind: "turn_timeout",
        runAt: dueAt,
        payload: { playerId: stage.turn.playerId, turnNumber: stage.turnNumber }
      });
      state = advanced.state;
      droppedEvents += advanced.events.filter((e) => e.type === "tankBattle.supplyDropped").length;
    }
    const stageAtDrop = tankBattleStage(state.stageState);
    expect(stageAtDrop.turnNumber).toBe(SUPPLY_DROP_INTERVAL_TURNS);
    expect(droppedEvents).toBe(1);
    expect((stageAtDrop.supplyCrates ?? []).length).toBeGreaterThanOrEqual(1);
    expect(stageAtDrop.lastAirdrop?.turnNumber).toBe(SUPPLY_DROP_INTERVAL_TURNS);
  });

  it("keeps terrain low enough for open sky arcs and tapers both outer terrain ends naturally", () => {
    for (const seed of [101, 2024, 98765, 55555]) {
      const cols = generateTerrainColumns(seed);
      const solidIndices = cols
        .map((col, idx) => (col.length > 0 ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(solidIndices.length).toBeGreaterThan(80);

      // Every surface point stays in the lower half of the battlefield (open sky >= 52% of height)
      const highestTopY = Math.min(...solidIndices.map((idx) => cols[idx]![0]![0]));
      expect(highestTopY).toBeGreaterThanOrEqual(WORLD_HEIGHT * 0.52);

      // Left & right outermost solid tips taper smoothly (thin cliff nose overhanging abyss, lower than inland ground)
      const firstSolidIdx = solidIndices[0]!;
      const lastSolidIdx = solidIndices[solidIndices.length - 1]!;
      const leftTip = cols[firstSolidIdx]![0]!;
      const rightTip = cols[lastSolidIdx]![0]!;
      expect(leftTip[1]).toBeLessThan(WORLD_HEIGHT);
      expect(rightTip[1]).toBeLessThan(WORLD_HEIGHT);
      expect(leftTip[0]).toBeGreaterThan(cols[firstSolidIdx + 5]![0]![0]);
      expect(rightTip[0]).toBeGreaterThan(cols[lastSolidIdx - 5]![0]![0]);
    }
  });

  it("detonates hit supply crates with splash damage to nearby tanks and triggers chain reactions", () => {
    const state = startedState(100);
    const stage = tankBattleStage(state.stageState);
    const flatCols: TerrainColumn[] = Array.from({ length: WORLD_WIDTH / TERRAIN_STEP + 1 }, () => [[480, WORLD_HEIGHT]]);
    stage.terrainColumns = flatCols;
    stage.terrain = terrainTopHeights(flatCols);
    stage.wind = 0;
    stage.tanks[0] = { ...stage.tanks[0]!, x: 180, y: 470, facing: 1, health: 100 };

    // Find exact landing x of a standard shell, place Crate 1 at impact, Crate 2 within chain range,
    // and place enemy tank next to Crate 2 (outside the initial shell's blast radius!)
    const preview = simulateTrajectory({
      start: { x: 199, y: 450 },
      facing: 1,
      angle: 45,
      power: 28,
      gravity: stage.gravity,
      wind: 0,
      terrain: stage.terrain,
      terrainColumns: flatCols,
      tanks: [stage.tanks[0]!],
      shooterPlayerId: "p1"
    });
    if (!preview.impact) throw new Error("test shot must impact");
    const impactX = preview.impact.x;

    stage.supplyCrates = [
      { id: 1, x: impactX, y: 468, item: "grenade", spawnedTurn: 1 },
      { id: 2, x: impactX + 52, y: 468, item: "scatter", spawnedTurn: 1 }
    ];
    // Enemy tank is 86px away from initial shell impact (> 44px shell radius), but only 34px from Crate 2!
    stage.tanks[1] = { ...stage.tanks[1]!, x: impactX + 86, y: 470, facing: -1, health: 100 };
    state.stageState = stage as unknown as Record<string, unknown>;

    const fired = tankBattleDefinition.applyAction(
      { state: cloneState(state), now: 300 },
      action("p1", { angle: 45, power: 28, item: "none" })
    );
    const resolving = tankBattleStage(fired.state.stageState);
    expect(resolving.lastShot?.crateExplosions).toHaveLength(2);
    expect(resolving.lastShot?.crateExplosions?.map((c) => c.crateId)).toEqual([1, 2]);
    // Chain reaction crate has larger delayMs than primary crate
    expect(resolving.lastShot!.crateExplosions![1]!.delayMs).toBeGreaterThan(
      resolving.lastShot!.crateExplosions![0]!.delayMs
    );

    const deadline = deadlineOf(resolving);
    const resolved = tankBattleDefinition.applyTimer!({ state: fired.state, now: deadline }, {
      id: "crate-chain-resolution",
      kind: "turn_timeout",
      runAt: deadline,
      payload: { reason: "shot_resolution", turnNumber: 1 }
    });
    const finalStage = tankBattleStage(resolved.state.stageState);
    // Both detonated crates are removed
    expect(finalStage.supplyCrates).toEqual([]);
    // Enemy tank took splash blast damage from Crate 2's chain explosion
    const enemy = finalStage.tanks.find((t) => t.playerId === "p2")!;
    expect(enemy.health).toBeLessThan(100);
    const enemyDmg = finalStage.lastShot!.damage.find((d) => d.playerId === "p2")!;
    expect(enemyDmg.blastDamage).toBeGreaterThan(0);
    expect(resolved.events.map((e) => e.type)).toContain("tankBattle.supplyExploded");
  });

  it("accounts for blocking supply crates when the bot simulates candidate trajectories", () => {
    const clearState = botState(0);
    const baseline = selectBotPayload(cloneState(clearState), "high");

    // Place a supply crate directly along the bot's baseline trajectory near the shooter
    const blockedState = cloneState(clearState);
    const stage = tankBattleStage(blockedState.stageState);
    const shooter = stage.tanks[0]!;
    const preview = simulateTrajectory({
      start: { x: shooter.x + 19, y: shooter.y - 20 },
      facing: 1,
      angle: baseline.angle,
      power: baseline.power,
      gravity: stage.gravity,
      wind: 0,
      terrain: stage.terrain,
      tanks: stage.tanks,
      shooterPlayerId: shooter.playerId
    });
    const blockingPoint = preview.trajectory[Math.min(10, preview.trajectory.length - 1)]!;
    stage.supplyCrates = [{ id: 1, x: blockingPoint.x, y: blockingPoint.y, item: "grenade", spawnedTurn: 1 }];
    blockedState.stageState = stage as unknown as Record<string, unknown>;

    const adjusted = selectBotPayload(blockedState, "high");
    // The bot should choose a different arc instead of blindly firing into the blocking crate
    expect(`${adjusted.angle}:${adjusted.power}`).not.toBe(`${baseline.angle}:${baseline.power}`);
  });
});
