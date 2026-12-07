import { cloneState, type ClientGameAction, type RoomState } from "@bighouse/game-sdk/server";
import { describe, expect, it } from "vitest";
import { carveAndSettleTerrain, generateTerrain, simulateTrajectory, tankFacing, terrainHeightAt } from "../src/physics";
import { tankBattleDefinition, tankBattleStage } from "../src/server";
import { TERRAIN_STEP, WORLD_HEIGHT, WORLD_WIDTH, type TankBattlePlayerState, type TankBattleStageState } from "../src/types";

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
    expect(new Set(choices.map((choice) => choice.payload.item))).toEqual(new Set(["none", "megaBlast"]));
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
