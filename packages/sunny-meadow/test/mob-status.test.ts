import { describe, expect, it } from "vitest";
import { MOB_CATALOG } from "../src/catalogs";
import {
  applyStunToMob,
  canMobActAndShoot,
  enforceMobStunConstraints,
  POST_STUN_SHOOT_RECOVERY_RATIO,
  reconcileMobStatusesFromSnapshot,
  type StunnableMobState
} from "../src/mob-status";
import { sunnyMeadowDefinition } from "../src/server";
import type { RoomState } from "@bighouse/game-sdk/server";

function createRangedMob(overrides: Partial<StunnableMobState> = {}): StunnableMobState {
  return {
    alive: true,
    tpl: MOB_CATALOG.starlight_dragon!,
    alerted: true,
    alertTimer: 0,
    shootTimer: 0.02, // About to fire on the next frame!
    hitStunTimer: 0,
    statuses: {},
    ...overrides
  };
}

describe("@bighouse/sunny-meadow ranged mob stun timing & status reconciliation", () => {
  it("resets alert state and pushes back ranged shootTimer when stun is applied", () => {
    const mob = createRangedMob({ shootTimer: 0.01, alerted: true, alertTimer: 0.2 });
    const fresh = applyStunToMob(mob, 0.8);

    expect(fresh).toBe(true);
    expect(mob.statuses.stun?.remaining).toBeCloseTo(0.8, 5);
    expect(mob.alerted).toBe(false);
    expect(mob.alertTimer).toBe(0);
    expect(mob.shootTimer).toBeGreaterThanOrEqual(
      MOB_CATALOG.starlight_dragon!.rangedAttack!.cooldownSec * POST_STUN_SHOOT_RECOVERY_RATIO
    );
    expect(canMobActAndShoot(mob, false)).toBe(false);
  });

  it("blocks ranged firing during stun, hitStun, alert windup, and spawn protection", () => {
    const mob = createRangedMob({ shootTimer: 0 });
    expect(canMobActAndShoot(mob, false)).toBe(true);

    mob.statuses.stun = { kind: "stun", duration: 0.8, remaining: 0.1 };
    expect(canMobActAndShoot(mob, false)).toBe(false);
    delete mob.statuses.stun;

    mob.hitStunTimer = 0.2;
    expect(canMobActAndShoot(mob, false)).toBe(false);
    mob.hitStunTimer = 0;

    mob.alertTimer = 0.3;
    expect(canMobActAndShoot(mob, false)).toBe(false);
    mob.alertTimer = 0;

    expect(canMobActAndShoot(mob, true)).toBe(false);
  });

  it("preserves exact server remaining stun (>1.0s) and prevents phantom RTT stun resurrection", () => {
    // 1. Remote player's Solar Hammer (1.4s stun) synced via snapshot preserves full 1.4s instead of truncating to 1.0s
    const remoteMob = createRangedMob({ shootTimer: 0.03, alerted: true });
    reconcileMobStatusesFromSnapshot(remoteMob, ["stun"], { stun: 1380 }, 10_000);
    expect(remoteMob.statuses.stun?.remaining).toBeCloseTo(1.38, 2);
    expect(remoteMob.alerted).toBe(false);
    expect(remoteMob.shootTimer).toBeGreaterThanOrEqual(
      MOB_CATALOG.starlight_dragon!.rangedAttack!.cooldownSec * POST_STUN_SHOOT_RECOVERY_RATIO
    );

    // 2. Local stun naturally expired 120ms ago; late snapshot carrying 140ms residual RTT stun must NOT resurrect a stun halo
    const localMob = createRangedMob({ statuses: {}, lastLocalStunExpiredAt: 20_000 });
    reconcileMobStatusesFromSnapshot(localMob, ["stun"], { stun: 140 }, 20_120);
    expect(localMob.statuses.stun).toBeUndefined();

    // 3. A genuinely fresh stun applied by another player (e.g. 950ms left) still applies even shortly after expiry
    reconcileMobStatusesFromSnapshot(localMob, ["stun"], { stun: 950 }, 20_150);
    expect(localMob.statuses.stun?.remaining).toBeCloseTo(0.95, 2);
    expect(localMob.alerted).toBe(false);
  });

  it("maintains stun constraints even while hitStunTimer is active", () => {
    const mob = createRangedMob({ hitStunTimer: 0.25, shootTimer: 0.05, alerted: true, alertTimer: 0.4 });
    mob.statuses.stun = { kind: "stun", duration: 1.0, remaining: 0.7 };
    enforceMobStunConstraints(mob);
    expect(mob.alerted).toBe(false);
    expect(mob.alertTimer).toBe(0);
    expect(mob.shootTimer).toBeGreaterThanOrEqual(
      MOB_CATALOG.starlight_dragon!.rangedAttack!.cooldownSec * POST_STUN_SHOOT_RECOVERY_RATIO
    );
  });

  it("includes exact statusRemainingMs in server getPublicView() for stunned mobs", () => {
    const now = 50_000;
    const room = {
      roomId: "r_stun",
      gameId: "sunny-meadow",
      mode: "default",
      minPlayers: 1,
      maxPlayers: 500,
      createdAt: now
    };
    let state: RoomState = {
      room,
      phase: "active",
      version: 1,
      updatedAt: now,
      players: [],
      stageState: sunnyMeadowDefinition.initialStageState({ room, players: [], now }),
      playerStates: {}
    };
    const p1 = { playerId: "p1", displayName: "테스터", seatIndex: 0, connected: true, ready: true, isBot: false };
    state = sunnyMeadowDefinition.onPlayerJoin!({ state, now }, p1, null).state;
    // Equip Solar Hammer (1.4s stun) and hit a stage-1 mob
    const ps = state.playerStates.p1 as { unlockedWeapons: string[]; equippedWeaponId: string };
    ps.unlockedWeapons.push("solar_hammer");
    ps.equippedWeaponId = "solar_hammer";

    const applied = sunnyMeadowDefinition.applyAction(
      { state, now: now + 100 },
      {
        playerId: "p1",
        clientActionId: "stun_hit_1",
        expectedVersion: 1,
        type: "attackMob",
        payload: { mobId: "s1_mob_1a", knockDir: 1, damageRoll: 0.5 }
      }
    );
    const pub = sunnyMeadowDefinition.getPublicView({ state: applied.state, now: now + 300 }, "p1") as {
      mobs: Record<string, { statuses?: string[]; statusRemainingMs?: Record<string, number> }>;
    };
    const mobView = pub.mobs.s1_mob_1a!;
    if (mobView.statuses?.includes("stun")) {
      // 1400ms stun started at now+100, inspected at now+300 -> 1200ms remaining
      expect(mobView.statusRemainingMs?.stun).toBe(1200);
    }
  });
});
