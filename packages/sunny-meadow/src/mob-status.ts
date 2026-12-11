import type { ActiveStatusEffect, MobTemplate, StatusEffectKind } from "./types";

export type StunnableMobState = {
  alive: boolean;
  tpl: Pick<MobTemplate, "rangedAttack">;
  alerted: boolean;
  alertTimer: number;
  shootTimer: number;
  hitStunTimer: number;
  statuses: Partial<Record<StatusEffectKind, ActiveStatusEffect>>;
  /** Local timestamp (ms) when a predicted stun naturally expired, used to ignore late RTT residual snapshots. */
  lastLocalStunExpiredAt?: number | undefined;
};

/**
 * Minimum post-stun ranged fire delay as a fraction of the mob's ranged cooldown,
 * ensuring a ranged mob never fires instantaneously the frame stun expires.
 */
export const POST_STUN_SHOOT_RECOVERY_RATIO = 0.75;

/**
 * Grace window (ms) after a local stun naturally expires during which a late
 * snapshot carrying residual network-RTT stun is ignored instead of resurrecting
 * a phantom stun halo on an already-awake mob.
 */
export const STUN_RTT_RESURRECT_GUARD_MS = 400;

/**
 * Enforces stun invariants on a mob: clears alert state/telegraph and pushes back
 * ranged attack cooldown so the mob cannot fire during or immediately after stun.
 */
export function enforceMobStunConstraints(mob: StunnableMobState): void {
  mob.alertTimer = 0;
  mob.alerted = false;
  if (mob.tpl.rangedAttack) {
    const minRecovery = mob.tpl.rangedAttack.cooldownSec * POST_STUN_SHOOT_RECOVERY_RATIO;
    if (mob.shootTimer < minRecovery) {
      mob.shootTimer = minRecovery;
    }
  }
}

/**
 * Applies or extends stun on a mob and guarantees ranged cooldown + alert reset.
 */
export function applyStunToMob(mob: StunnableMobState, durationSec: number): boolean {
  const prev = mob.statuses.stun;
  const isFresh = !prev || prev.remaining <= 0.05;
  mob.statuses.stun = {
    kind: "stun",
    duration: durationSec,
    remaining: Math.max(prev?.remaining ?? 0, durationSec)
  };
  mob.lastLocalStunExpiredAt = undefined;
  enforceMobStunConstraints(mob);
  return isFresh;
}

/**
 * Reconciles active mob statuses from a server snapshot using exact server remaining
 * durations (`statusRemainingMs`) when present, preventing both premature truncation
 * of long stuns (> 1.0s) and phantom 1.0s stun re-application after local expiry.
 */
export function reconcileMobStatusesFromSnapshot(
  mob: StunnableMobState,
  serverStatuses: readonly StatusEffectKind[] | undefined,
  serverRemainingMs: Partial<Record<StatusEffectKind, number>> | undefined,
  nowMs: number
): void {
  if (!mob.alive) {
    mob.statuses = {};
    mob.lastLocalStunExpiredAt = undefined;
    return;
  }
  if (!serverStatuses || serverStatuses.length === 0) return;

  for (const stKind of serverStatuses) {
    const rawRemMs = serverRemainingMs?.[stKind];
    const hasExactRem = typeof rawRemMs === "number" && Number.isFinite(rawRemMs);
    const remainingSec = hasExactRem ? Math.max(0, rawRemMs / 1000) : 1.0;

    if (remainingSec <= 0.05) continue;

    if (stKind === "stun") {
      const existing = mob.statuses.stun;
      const recentlyExpiredLocally =
        (!existing || existing.remaining <= 0) &&
        typeof mob.lastLocalStunExpiredAt === "number" &&
        nowMs - mob.lastLocalStunExpiredAt < STUN_RTT_RESURRECT_GUARD_MS;

      // Ignore tiny residual RTT stun from a snapshot of our own just-finished stun.
      if (recentlyExpiredLocally && (!hasExactRem || remainingSec <= 0.45)) {
        continue;
      }

      if (!existing || existing.remaining <= 0) {
        mob.statuses.stun = {
          kind: "stun",
          duration: Math.max(remainingSec, 0.5),
          remaining: remainingSec
        };
        mob.lastLocalStunExpiredAt = undefined;
        enforceMobStunConstraints(mob);
      } else if (hasExactRem && remainingSec > existing.remaining + 0.15) {
        // Extend if another player refreshed stun on the server.
        existing.remaining = remainingSec;
        existing.duration = Math.max(existing.duration, remainingSec);
        enforceMobStunConstraints(mob);
      }
      continue;
    }

    const existing = mob.statuses[stKind];
    if (!existing || existing.remaining <= 0) {
      mob.statuses[stKind] = {
        kind: stKind,
        duration: remainingSec,
        remaining: remainingSec
      };
    } else if (hasExactRem && remainingSec > existing.remaining + 0.15) {
      existing.remaining = remainingSec;
      existing.duration = Math.max(existing.duration, remainingSec);
    }
  }
}

/**
 * Returns true if a ranged mob is strictly allowed to advance its shoot timer and fire.
 */
export function canMobActAndShoot(
  mob: Pick<StunnableMobState, "alive" | "hitStunTimer" | "alertTimer" | "statuses">,
  isProtected: boolean
): boolean {
  if (!mob.alive || isProtected) return false;
  if (mob.hitStunTimer > 0 || mob.alertTimer > 0) return false;
  if (mob.statuses.stun && mob.statuses.stun.remaining > 0) return false;
  return true;
}
