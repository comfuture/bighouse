import {
  FALL_DAMAGE_THRESHOLD_PX,
  GRENADE_FUSE_DEFAULT,
  GRENADE_FUSE_MAX,
  GRENADE_FUSE_MIN,
  MAX_ACTIVE_CRATES,
  MAX_MOVE_STEP_PX,
  SCATTER_SUB_COUNT,
  TERRAIN_STEP,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type BattlePoint,
  type GrenadeBounce,
  type SubProjectileShot,
  type SupplyCrate,
  type TankItem,
  type TankItemSelection,
  type TankState,
  type TerrainColumn,
  type TerrainSpan
} from "./types";

export type ItemStats = {
  explosionRadius: number;
  maxDamage: number;
  particleSplashRadius: number;
  maxParticleDamage: number;
};

export type ParticleSplashResult = {
  damage: number;
  fragmentHits: number;
  distance: number;
  splashRadius: number;
};

export type TrajectoryInput = {
  start: BattlePoint;
  facing: -1 | 1;
  angle: number;
  power: number;
  gravity: number;
  wind: number;
  terrain: number[];
  terrainColumns?: TerrainColumn[];
  tanks: TankState[];
  crates?: SupplyCrate[];
  shooterPlayerId: string;
  worldWidth?: number;
  worldHeight?: number;
  terrainStep?: number;
};

export type TrajectoryResult = {
  trajectory: BattlePoint[];
  result: "impact" | "miss";
  impact?: BattlePoint;
  directHitPlayerId?: string;
  directHitCrateId?: number;
};

export type GrenadeTrajectoryResult = TrajectoryResult & {
  bounces: GrenadeBounce[];
  fuseSeconds: number;
  fuseDurationMs: number;
};

export type ScatterTrajectoryResult = {
  trajectory: BattlePoint[];
  splitPoint?: BattlePoint;
  splitAtMs: number;
  subShots: SubProjectileShot[];
  result: "impact" | "miss";
  impact?: BattlePoint;
  directHitPlayerId?: string;
};

export type TankMoveResult = {
  x: number;
  y: number;
  facing: -1 | 1;
  moved: boolean;
  fallDistance: number;
  fallDamage: number;
  fellIntoAbyss: boolean;
  collectedCrateIds: number[];
};

export type AirdropPlan = {
  crates: Array<{ x: number; y: number; item: TankItem }>;
  direction: -1 | 1;
  planeY: number;
  nextFavoredSeat: 0 | 1;
  rngState: number;
};

export function itemStats(item: TankItemSelection): ItemStats {
  if (item === "megaBlast") {
    return { explosionRadius: 68, maxDamage: 52, particleSplashRadius: 132, maxParticleDamage: 18 };
  }
  if (item === "warhead") {
    return { explosionRadius: 44, maxDamage: 82, particleSplashRadius: 106, maxParticleDamage: 24 };
  }
  if (item === "grenade") {
    return { explosionRadius: 50, maxDamage: 58, particleSplashRadius: 96, maxParticleDamage: 16 };
  }
  if (item === "scatter") {
    return { explosionRadius: 22, maxDamage: 18, particleSplashRadius: 44, maxParticleDamage: 5 };
  }
  return { explosionRadius: 44, maxDamage: 52, particleSplashRadius: 102, maxParticleDamage: 16 };
}

export function computeFallDamage(fallDistance: number): number {
  if (!Number.isFinite(fallDistance) || fallDistance <= FALL_DAMAGE_THRESHOLD_PX) return 0;
  return Math.min(45, Math.round((fallDistance - FALL_DAMAGE_THRESHOLD_PX) * 0.36));
}

/**
 * Models deterministic terrain fragments outside the normal blast circle.
 * Callers must only use this for terrain impacts; direct hits use their own
 * mutually-exclusive damage component.
 */
export function particleSplashDamage(input: {
  impact: BattlePoint;
  target: Pick<TankState, "playerId" | "x" | "y">;
  explosionRadius: number;
  splashRadius: number;
  maxParticleDamage: number;
  seed: number;
}): ParticleSplashResult {
  const distance = Math.hypot(input.impact.x - input.target.x, input.impact.y - (input.target.y - 8));
  if (distance <= input.explosionRadius || distance >= input.splashRadius || input.maxParticleDamage <= 0) {
    return {
      damage: 0,
      fragmentHits: 0,
      distance: round(distance * 100) / 100,
      splashRadius: input.splashRadius
    };
  }

  const span = Math.max(1, input.splashRadius - input.explosionRadius);
  const proximity = clamp((input.splashRadius - distance) / span, 0, 1);
  const random = nextRandom(hashSeed(`${input.seed}:${input.target.playerId}:${round(input.impact.x * 10)}:${round(input.impact.y * 10)}`));
  const density = 0.68 + random.value * 0.32;
  const fragmentHits = Math.max(1, round(1 + proximity * 5 + random.value * 2));
  const damage = Math.max(1, round(input.maxParticleDamage * proximity * density));
  return {
    damage,
    fragmentHits,
    distance: round(distance * 100) / 100,
    splashRadius: input.splashRadius
  };
}

export function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function nextRandom(state: number): { state: number; value: number } {
  const nextState = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return { state: nextState, value: nextState / 0x1_0000_0000 };
}

export function windFromState(state: number): { state: number; wind: number } {
  const random = nextRandom(state);
  return {
    state: random.state,
    wind: round((random.value * 24 - 12) * 10) / 10
  };
}

export function columnsFromHeightmap(terrain: number[], height = WORLD_HEIGHT): TerrainColumn[] {
  return terrain.map((topY) => {
    if (!Number.isFinite(topY) || topY >= height - 2) return [];
    const clampedTop = round(clamp(topY, 0, height - 2) * 10) / 10;
    return [[clampedTop, height]];
  });
}

export function terrainTopHeights(columns: TerrainColumn[], height = WORLD_HEIGHT): number[] {
  return columns.map((column) => {
    const first = column[0];
    return first ? round(first[0] * 10) / 10 : height;
  });
}

export function resolveTerrainColumns(terrain: number[], terrainColumns?: TerrainColumn[], height = WORLD_HEIGHT): TerrainColumn[] {
  if (terrainColumns && terrainColumns.length === terrain.length) {
    // Ensure terrainColumns stays authoritative unless a caller/test directly overwrote the legacy 1D heightmap.
    let inSync = true;
    const stride = Math.max(1, Math.floor(terrain.length / 16));
    for (let i = 0; i < terrain.length; i += stride) {
      const colTop = terrainColumns[i]?.[0]?.[0] ?? height;
      if (Math.abs(colTop - (terrain[i] ?? height)) > 1.5) {
        inSync = false;
        break;
      }
    }
    if (inSync) return terrainColumns;
  }
  return columnsFromHeightmap(terrain, height);
}

/**
 * Generates complex 2D column-span terrain featuring:
 * - Multi-ridge hills, mesas, and valleys
 * - Outer bottomless cliffs (abyss edges on far left and far right)
 * - A dramatic central chasm (sometimes spanned by a breakable stone bridge)
 * - Random-shaped underground hollow caverns beneath both players' territories and mid-field
 */
export function generateTerrainColumns(
  seed: number,
  width = WORLD_WIDTH,
  height = WORLD_HEIGHT,
  step = TERRAIN_STEP
): TerrainColumn[] {
  const count = Math.floor(width / step) + 1;
  let randomState = seed || 1;
  const rand = (): number => {
    const r = nextRandom(randomState);
    randomState = r.state;
    return r.value;
  };

  const phases = [rand() * Math.PI * 2, rand() * Math.PI * 2, rand() * Math.PI * 2, rand() * Math.PI * 2];

  let drift = 0;
  const rawSurface = Array.from({ length: count }, (_, index) => {
    const x = index * step;
    drift = clamp(drift + (rand() - 0.5) * 6, -18, 18);
    // Keep terrain low enough to preserve generous open sky for high-arc shots,
    // while retaining depth below for multi-layered underground caverns.
    const baseY =
      height * 0.64 +
      Math.sin(x / 115 + phases[0]!) * 34 +
      Math.sin(x / 52 + phases[1]!) * 15 +
      Math.sin(x / 230 + phases[2]!) * 24 +
      Math.sin(x / 29 + phases[3]!) * 6 +
      drift;
    return clamp(baseY, height * 0.54, height * 0.72);
  });

  // Smooth the macro surface while preserving natural ridges and valleys
  let surface = rawSurface;
  for (let pass = 0; pass < 3; pass += 1) {
    surface = surface.map((value, index, values) => {
      const previous = values[Math.max(0, index - 1)] ?? value;
      const next = values[Math.min(values.length - 1, index + 1)] ?? value;
      return previous * 0.24 + value * 0.52 + next * 0.24;
    });
  }

  // Gently level spawn ledges around P1 (x=152) and P2 (x=848) so tanks start safely on walkable ground
  const p1SpawnX = spawnXForSeat(0);
  const p2SpawnX = spawnXForSeat(1);
  const levelAround = (centerX: number, halfWidth: number) => {
    const centerIdx = Math.round(clamp(centerX / step, 0, count - 1));
    const targetY = clamp(surface[centerIdx] ?? height * 0.62, height * 0.56, height * 0.68);
    for (let i = 0; i < count; i += 1) {
      const dist = Math.abs(i * step - centerX);
      if (dist < halfWidth) {
        const blend = 1 - dist / halfWidth;
        const smooth = blend * blend * (3 - 2 * blend);
        surface[i] = surface[i]! * (1 - smooth * 0.85) + targetY * (smooth * 0.85);
      }
    }
  };
  levelAround(p1SpawnX, 56);
  levelAround(p2SpawnX, 56);

  // Initialize every column as solid from surface[i] to bottom of world
  let columns: TerrainColumn[] = surface.map((y) => [[round(y * 10) / 10, height]]);

  // 1. Natural tapered headland cliffs (완만하게 좁아지며 떨어지는 자연스러운 지형 끝)
  // Leaves a real outer abyss margin on far left/right without abrupt vertical slicing.
  const leftCliffCols = Math.round((24 + rand() * 14) / step);
  const rightCliffCols = Math.round((24 + rand() * 14) / step);
  const leftTaperCols = Math.round((56 + rand() * 20) / step);
  const rightTaperCols = Math.round((56 + rand() * 20) / step);
  for (let i = 0; i < leftCliffCols; i += 1) {
    columns[i] = [];
  }
  for (let offset = 0; offset < leftTaperCols; offset += 1) {
    const idx = leftCliffCols + offset;
    if (idx >= count) break;
    const t = (offset + 1) / (leftTaperCols + 1); // 0 at outer tip -> 1 inland
    const baseTop = surface[idx] ?? height * 0.64;
    const dropTop = (1 - t) ** 1.85 * (height * 0.15);
    const topY = round(clamp(baseTop + dropTop, height * 0.54, height - 38) * 10) / 10;
    // Taper underside smoothly upward toward the outer tip like a coastal cliff overhang
    const thickness = 22 + (t ** 0.78) * (height - topY - 22);
    const bottomY = round(clamp(topY + thickness, topY + 18, height) * 10) / 10;
    columns[idx] = [[topY, bottomY]];
  }
  for (let i = count - rightCliffCols; i < count; i += 1) {
    columns[i] = [];
  }
  for (let offset = 0; offset < rightTaperCols; offset += 1) {
    const idx = count - rightCliffCols - 1 - offset;
    if (idx < 0) break;
    const t = (offset + 1) / (rightTaperCols + 1);
    const baseTop = surface[idx] ?? height * 0.64;
    const dropTop = (1 - t) ** 1.85 * (height * 0.15);
    const topY = round(clamp(baseTop + dropTop, height * 0.54, height - 38) * 10) / 10;
    const thickness = 22 + (t ** 0.78) * (height - topY - 22);
    const bottomY = round(clamp(topY + thickness, topY + 18, height) * 10) / 10;
    columns[idx] = [[topY, bottomY]];
  }

  // 2. Central cliff chasm (bottomless canyon with softly beveled rims, ~50% chance of a breakable bridge)
  const chasmCenterX = width * (0.45 + rand() * 0.10);
  const chasmHalfWidth = 26 + rand() * 14;
  const shoulderWidth = 24;
  const hasStoneBridge = rand() > 0.48;
  const bridgeCenterIdx = Math.round(clamp(chasmCenterX / step, 0, count - 1));
  const bridgeTop = clamp((surface[bridgeCenterIdx] ?? height * 0.64) + 8, height * 0.56, height * 0.72);
  const bridgeThickness = 28 + rand() * 10;

  for (let i = leftCliffCols + 2; i < count - rightCliffCols - 2; i += 1) {
    const x = i * step;
    const dist = Math.abs(x - chasmCenterX);
    if (dist <= chasmHalfWidth) {
      if (hasStoneBridge) {
        const arch = (1 - (dist / chasmHalfWidth) ** 2) * 8;
        const top = round((bridgeTop - arch) * 10) / 10;
        const bottom = round(clamp(top + bridgeThickness - arch * 0.3, top + 16, height - 36) * 10) / 10;
        columns[i] = [[top, bottom]];
      } else {
        columns[i] = [];
      }
    } else if (!hasStoneBridge && dist <= chasmHalfWidth + shoulderWidth) {
      // Gently slope the canyon shoulders inward so the gap reads as a natural rocky gorge
      const shoulderT = (dist - chasmHalfWidth) / shoulderWidth; // 0 at rim -> 1 inland
      const existing = columns[i]?.[0];
      if (existing) {
        const rimDrop = (1 - shoulderT) ** 1.6 * 22;
        const topY = round(clamp(existing[0] + rimDrop, height * 0.54, height - 36) * 10) / 10;
        columns[i] = [[topY, existing[1]]];
      }
    }
  }

  // 3. Random-shaped underground hollow caverns (땅 아래쪽 랜덤한 모양의 빈 공간)
  const carveOrganicCavern = (
    centerX: number,
    crustThickness: number,
    cavityRx: number,
    cavityRy: number,
    openBottom: boolean
  ) => {
    const centerIdx = Math.round(clamp(centerX / step, 0, count - 1));
    const localTop = columns[centerIdx]?.[0]?.[0] ?? height * 0.64;
    const baseCenterY = clamp(localTop + crustThickness + cavityRy, localTop + 44, height - (openBottom ? 18 : 66));
    const blobs = [
      { cx: centerX, cy: baseCenterY, rx: cavityRx, ry: cavityRy },
      { cx: centerX - cavityRx * (0.45 + rand() * 0.25), cy: baseCenterY + (rand() - 0.5) * 18, rx: cavityRx * (0.55 + rand() * 0.25), ry: cavityRy * (0.65 + rand() * 0.3) },
      { cx: centerX + cavityRx * (0.45 + rand() * 0.25), cy: baseCenterY + (rand() - 0.5) * 18, rx: cavityRx * (0.55 + rand() * 0.25), ry: cavityRy * (0.65 + rand() * 0.3) }
    ];

    for (let i = leftCliffCols + 3; i < count - rightCliffCols - 3; i += 1) {
      const x = i * step;
      let minCutY = Number.POSITIVE_INFINITY;
      let maxCutY = Number.NEGATIVE_INFINITY;
      for (const blob of blobs) {
        const dx = (x - blob.cx) / blob.rx;
        if (Math.abs(dx) >= 1) continue;
        const dy = Math.sqrt(Math.max(0, 1 - dx * dx)) * blob.ry;
        minCutY = Math.min(minCutY, blob.cy - dy);
        maxCutY = Math.max(maxCutY, blob.cy + dy);
      }
      if (!Number.isFinite(minCutY) || maxCutY <= minCutY) continue;

      const currentCol = columns[i];
      if (!currentCol || currentCol.length === 0) continue;
      const topSurface = currentCol[0]![0];
      // Preserve a solid crust layer above the cavern so tanks stand over it until bombed!
      const safeCutTop = Math.max(minCutY, topSurface + 30);
      const safeCutBottom = openBottom ? height + 4 : Math.min(maxCutY, height - 38);
      if (safeCutBottom - safeCutTop < 22) continue;
      columns[i] = subtractIntervalFromColumn(currentCol, safeCutTop, safeCutBottom);
    }
  };

  // Cavern beneath Player 1's territory (solid floor below -> fall damage + cave landing!)
  carveOrganicCavern(
    p1SpawnX + 18 + (rand() - 0.5) * 52,
    34 + rand() * 14,
    56 + rand() * 24,
    28 + rand() * 12,
    false
  );

  // Cavern beneath Player 2's territory (independent random shape, fair depth & floor)
  carveOrganicCavern(
    p2SpawnX - 18 + (rand() - 0.5) * 52,
    34 + rand() * 14,
    56 + rand() * 24,
    28 + rand() * 12,
    false
  );

  // Mid-left flank cavern (50% chance of bottomless undercut cliff if bombed all the way through)
  const midLeftOpen = rand() > 0.5;
  carveOrganicCavern(
    width * (0.31 + rand() * 0.06),
    34 + rand() * 16,
    44 + rand() * 20,
    26 + rand() * 12,
    midLeftOpen
  );

  // Mid-right flank cavern (mirrors bottomless risk fairly across the map)
  carveOrganicCavern(
    width * (0.63 + rand() * 0.06),
    34 + rand() * 16,
    44 + rand() * 20,
    26 + rand() * 12,
    !midLeftOpen
  );

  return columns.map((col) => normalizeColumn(col, height));
}

export function generateTerrain(seed: number, width = WORLD_WIDTH, height = WORLD_HEIGHT, step = TERRAIN_STEP): number[] {
  return terrainTopHeights(generateTerrainColumns(seed, width, height, step), height);
}

export function terrainHeightAt(terrain: number[], x: number, step = TERRAIN_STEP): number {
  if (terrain.length === 0) return WORLD_HEIGHT;
  const index = clamp(x / step, 0, terrain.length - 1);
  const left = Math.floor(index);
  const right = Math.min(terrain.length - 1, left + 1);
  const mix = index - left;
  return (terrain[left] ?? WORLD_HEIGHT) * (1 - mix) + (terrain[right] ?? WORLD_HEIGHT) * mix;
}

export function isSolidAt(
  columns: TerrainColumn[],
  x: number,
  y: number,
  step = TERRAIN_STEP,
  height = WORLD_HEIGHT
): boolean {
  if (columns.length === 0 || y < 0 || y >= height) return false;
  const index = Math.round(clamp(x / step, 0, columns.length - 1));
  const column = columns[index];
  if (!column || column.length === 0) return false;
  for (const [top, bottom] of column) {
    if (y >= top && y <= bottom) return true;
  }
  return false;
}

/**
 * Finds the ground surface `y` supporting an entity whose feet are at `footY` at horizontal position `x`.
 * Returns `null` when there is no solid ground below (entity falls into the abyss).
 */
export function findSupportSurfaceY(
  columns: TerrainColumn[],
  x: number,
  footY: number,
  step = TERRAIN_STEP,
  maxStepUp = 4
): number | null {
  if (columns.length === 0) return null;
  const rawIdx = clamp(x / step, 0, columns.length - 1);
  const leftIdx = Math.floor(rawIdx);
  const rightIdx = Math.min(columns.length - 1, leftIdx + 1);
  const mix = rawIdx - leftIdx;

  const findInCol = (col: TerrainColumn | undefined): number | null => {
    if (!col || col.length === 0) return null;
    for (const [top, bottom] of col) {
      // Foot is sitting on or just above this span, or can step up onto it
      if (top >= footY - maxStepUp) return top;
      // Foot is slightly embedded inside the top lip of a span
      if (footY > top && footY <= bottom && footY - top <= maxStepUp + 6) return top;
    }
    return null;
  };

  const leftY = findInCol(columns[leftIdx]);
  const rightY = findInCol(columns[rightIdx]);

  if (leftY !== null && rightY !== null && Math.abs(leftY - rightY) <= 32) {
    return round((leftY * (1 - mix) + rightY * mix) * 10) / 10;
  }
  const nearest = findInCol(columns[Math.round(rawIdx)]);
  return nearest !== null ? round(nearest * 10) / 10 : null;
}

/**
 * Moves a tank horizontally across 2D terrain columns with slope climbing, ceiling headroom checks,
 * cavern floor drops (with fall damage), bottomless cliff drops (instant defeat), and crate pickups.
 */
export function moveTankOnTerrain(input: {
  columns: TerrainColumn[];
  tank: TankState;
  dx: number;
  crates?: SupplyCrate[];
  terrainStep?: number;
  worldWidth?: number;
  worldHeight?: number;
}): TankMoveResult {
  const step = input.terrainStep ?? TERRAIN_STEP;
  const worldWidth = input.worldWidth ?? WORLD_WIDTH;
  const worldHeight = input.worldHeight ?? WORLD_HEIGHT;
  const clampedDx = clamp(input.dx, -MAX_MOVE_STEP_PX, MAX_MOVE_STEP_PX);
  const direction: -1 | 1 = clampedDx < 0 ? -1 : 1;
  const startX = input.tank.x;
  let currentX = startX;
  let currentFootY = input.tank.y + 10;
  let moved = false;
  let fallDistance = 0;
  let fellIntoAbyss = false;
  const collectedCrateIds: number[] = [];
  const collectedSet = new Set<number>();

  const checkCrates = (x: number, y: number) => {
    if (!input.crates) return;
    for (const crate of input.crates) {
      if (collectedSet.has(crate.id)) continue;
      if (Math.abs(x - crate.x) <= 28 && Math.abs(y - crate.y) <= 32) {
        collectedSet.add(crate.id);
        collectedCrateIds.push(crate.id);
      }
    }
  };

  const totalDist = Math.abs(clampedDx);
  const subStepSize = 4;
  const subSteps = Math.max(1, Math.ceil(totalDist / subStepSize));
  const maxClimbStep = 14;
  const tankHeadroom = 24;

  for (let s = 0; s < subSteps; s += 1) {
    const remaining = totalDist - s * subStepSize;
    if (remaining <= 0.01) break;
    const stepDist = Math.min(subStepSize, remaining);
    const candidateX = clamp(currentX + direction * stepDist, 10, worldWidth - 10);
    if (Math.abs(candidateX - currentX) < 0.01) break;

    // Check for an unclimbable solid wall or low overhang BEFORE checking support below,
    // so driving into a steep rise blocks movement instead of reading as an abyss or
    // skipping past the wall onto a lower cavern floor.
    if (hasUnclimbableWallAt(input.columns, candidateX, currentFootY, step, maxClimbStep, tankHeadroom)) {
      break;
    }

    const supportY = findSupportSurfaceY(input.columns, candidateX, currentFootY, step, maxClimbStep);
    if (supportY === null) {
      // Walked off a cliff into the bottomless abyss!
      currentX = candidateX;
      fallDistance = Math.max(0, worldHeight - currentFootY);
      currentFootY = worldHeight + 40;
      fellIntoAbyss = true;
      moved = true;
      break;
    }

    // Check full destination headroom interval (supportY - tankHeadroom, supportY) against every
    // solid span so thin cavern ceilings cannot slip between point samples and trap the tank.
    if (hasCeilingCollisionAt(input.columns, candidateX, supportY, step, maxClimbStep, tankHeadroom)) {
      break;
    }

    const rise = currentFootY - supportY;
    if (rise > maxClimbStep) {
      // Wall too steep to climb
      break;
    }

    const drop = supportY - currentFootY;
    currentX = candidateX;
    currentFootY = supportY;
    moved = true;
    checkCrates(currentX, currentFootY - 10);

    if (drop > 20) {
      // Dropped off a ledge onto a lower terrace or cavern floor; stop horizontal motion after dropping
      fallDistance = drop;
      break;
    }
  }

  checkCrates(currentX, currentFootY - 10);

  return {
    x: round(currentX * 100) / 100,
    y: round((currentFootY - 10) * 100) / 100,
    facing: direction,
    moved,
    fallDistance: round(fallDistance * 10) / 10,
    fallDamage: fellIntoAbyss ? 0 : computeFallDamage(fallDistance),
    fellIntoAbyss,
    collectedCrateIds
  };
}

export function simulateTrajectory(input: TrajectoryInput): TrajectoryResult {
  const worldWidth = input.worldWidth ?? WORLD_WIDTH;
  const worldHeight = input.worldHeight ?? WORLD_HEIGHT;
  const terrainStep = input.terrainStep ?? TERRAIN_STEP;
  const columns = resolveTerrainColumns(input.terrain, input.terrainColumns, worldHeight);
  const radians = (input.angle * Math.PI) / 180;
  const speed = 78 + input.power * 2.52;
  const dt = 1 / 30;
  let x = input.start.x;
  let y = input.start.y;
  let velocityX = Math.cos(radians) * speed * input.facing;
  let velocityY = -Math.sin(radians) * speed;
  const trajectory: BattlePoint[] = [{ x: round(x * 100) / 100, y: round(y * 100) / 100, tMs: 0 }];

  for (let step = 1; step <= 420; step += 1) {
    const previousX = x;
    const previousY = y;
    velocityX += input.wind * dt;
    velocityY += input.gravity * dt;
    x += velocityX * dt;
    y += velocityY * dt;

    const segmentLength = Math.hypot(x - previousX, y - previousY);
    const segmentSamples = Math.max(1, Math.ceil(segmentLength / 2));
    for (let sample = 1; sample <= segmentSamples; sample += 1) {
      const mix = sample / segmentSamples;
      const sampleX = previousX + (x - previousX) * mix;
      const sampleY = previousY + (y - previousY) * mix;
      const sampleTimeMs = round(((step - 1 + mix) * dt) * 1000);
      if (sampleX < 0 || sampleX > worldWidth || sampleY > worldHeight + 60) {
        return { trajectory, result: "miss" };
      }
      if (step <= 4) continue;
      for (const tank of input.tanks) {
        if (tank.health <= 0 || (tank.playerId === input.shooterPlayerId && step < 12)) continue;
        const distance = Math.hypot(sampleX - tank.x, sampleY - (tank.y - 8));
        if (distance <= 17) {
          const impact = { x: round(sampleX * 100) / 100, y: round(sampleY * 100) / 100, tMs: sampleTimeMs };
          trajectory.push(impact);
          return { trajectory, result: "impact", impact, directHitPlayerId: tank.playerId };
        }
      }
      if (input.crates) {
        for (const crate of input.crates) {
          if (Math.hypot(sampleX - crate.x, sampleY - crate.y) <= 18) {
            const impact = { x: round(sampleX * 100) / 100, y: round(sampleY * 100) / 100, tMs: sampleTimeMs };
            trajectory.push(impact);
            return { trajectory, result: "impact", impact, directHitCrateId: crate.id };
          }
        }
      }
      if (isSolidAt(columns, sampleX, sampleY, terrainStep, worldHeight)) {
        const impact = { x: round(sampleX * 100) / 100, y: round(sampleY * 100) / 100, tMs: sampleTimeMs };
        trajectory.push(impact);
        return { trajectory, result: "impact", impact };
      }
    }

    if (step % 2 === 0) {
      trajectory.push({ x: round(x * 100) / 100, y: round(y * 100) / 100, tMs: round(step * dt * 1000) });
    }
  }

  return { trajectory, result: "miss" };
}

/**
 * Simulates a bouncing timed grenade: flies in an arc, bounces with mild elasticity
 * off terrain/walls/tanks (emitting metallic bounce events), rolls into craters/holes,
 * and detonates when `fuseSeconds` (1..5s) expires.
 */
export function simulateGrenadeTrajectory(
  input: TrajectoryInput & { fuseSeconds?: number }
): GrenadeTrajectoryResult {
  const worldWidth = input.worldWidth ?? WORLD_WIDTH;
  const worldHeight = input.worldHeight ?? WORLD_HEIGHT;
  const terrainStep = input.terrainStep ?? TERRAIN_STEP;
  const columns = resolveTerrainColumns(input.terrain, input.terrainColumns, worldHeight);
  const fuseSeconds = Math.round(clamp(input.fuseSeconds ?? GRENADE_FUSE_DEFAULT, GRENADE_FUSE_MIN, GRENADE_FUSE_MAX));
  const fuseDurationMs = fuseSeconds * 1000;

  // Scale grenade velocity by `timeScale` and accelerations by `timeScale^2` so its
  // parabolic range matches the standard cannon shell while flying at real-time shell speed
  // (~1.2-2.3s across the battlefield), making 1-5s fuse timers responsive and tactical.
  const timeScale = 3.0;
  const accelScale = timeScale * timeScale;
  const radians = (input.angle * Math.PI) / 180;
  const speed = (78 + input.power * 2.52) * timeScale;
  const dt = 1 / 60;
  const totalSteps = Math.round(fuseSeconds / dt);
  let x = input.start.x;
  let y = input.start.y;
  let vx = Math.cos(radians) * speed * input.facing;
  let vy = -Math.sin(radians) * speed;

  const trajectory: BattlePoint[] = [{ x: round(x * 100) / 100, y: round(y * 100) / 100, tMs: 0 }];
  const bounces: GrenadeBounce[] = [];
  let lastBounceMs = -1000;

  for (let step = 1; step <= totalSteps; step += 1) {
    const tMs = round(step * dt * 1000);
    // Grenades are heavier so wind affects them gently while scaled gravity gives crisp bounces
    vx += input.wind * 0.45 * accelScale * dt;
    vy += input.gravity * accelScale * dt;

    const prevX = x;
    const prevY = y;
    const nextX = x + vx * dt;
    const nextY = y + vy * dt;

    if (nextX < 0 || nextX > worldWidth || nextY > worldHeight + 48) {
      trajectory.push({ x: round(clamp(nextX, 0, worldWidth) * 100) / 100, y: round(nextY * 100) / 100, tMs });
      return { trajectory, result: "miss", bounces, fuseSeconds, fuseDurationMs: tMs };
    }

    // Check terrain collision along sub-steps
    const segLen = Math.hypot(nextX - prevX, nextY - prevY);
    const subCount = Math.max(1, Math.ceil(segLen / 2.5));
    let collided = false;
    let hitX = prevX;
    let hitY = prevY;
    for (let s = 1; s <= subCount; s += 1) {
      const m = s / subCount;
      const sx = prevX + (nextX - prevX) * m;
      const sy = prevY + (nextY - prevY) * m;
      if (isSolidAt(columns, sx, sy, terrainStep, worldHeight)) {
        collided = true;
        break;
      }
      hitX = sx;
      hitY = sy;
    }

    if (collided) {
      // Estimate outward surface normal from local solid neighborhood
      const normal = estimateSurfaceNormal(columns, hitX, hitY, terrainStep, worldHeight);
      const vn = vx * normal.x + vy * normal.y;
      if (vn < 0) {
        const impactSpeed = -vn;
        const vtX = vx - vn * normal.x;
        const vtY = vy - vn * normal.y;
        // Mild metallic elasticity (weak bounce) + realistic ground drag so the grenade
        // stays near its landing zone and rolls into craters instead of skidding across the map
        const restitution = impactSpeed > 110 ? 0.36 : 0.12;
        const friction = 0.54;
        vx = vtX * friction - vn * restitution * normal.x;
        vy = vtY * friction - vn * restitution * normal.y;

        if (impactSpeed > 75 && tMs - lastBounceMs >= 85) {
          lastBounceMs = tMs;
          bounces.push({
            x: round(hitX * 100) / 100,
            y: round(hitY * 100) / 100,
            tMs,
            speed: round(impactSpeed * 10) / 10
          });
        }
      }
      // Gently nudge out of surface along normal
      x = hitX + normal.x * 0.9;
      y = hitY + normal.y * 0.9;
      // Continuous ground rolling friction on near-flat terrain (still rolls freely down slopes)
      if (isSolidAt(columns, x, y + 3, terrainStep, worldHeight) && Math.abs(normal.x) < 0.22) {
        vx *= Math.hypot(vx, vy) < 35 ? 0.65 : 0.88;
        if (Math.abs(vy) < 28) vy = 0;
      }
    } else {
      x = nextX;
      y = nextY;
      // Soft bounce off living tanks (other than shooter right after launch)
      if (step > 6) {
        for (const tank of input.tanks) {
          if (tank.health <= 0 || (tank.playerId === input.shooterPlayerId && step < 14)) continue;
          const dx = x - tank.x;
          const dy = y - (tank.y - 10);
          const dist = Math.hypot(dx, dy);
          if (dist < 16 && dist > 0.01) {
            const nx = dx / dist;
            const ny = dy / dist;
            const vn = vx * nx + vy * ny;
            if (vn < 0) {
              vx = (vx - 1.45 * vn * nx) * 0.65;
              vy = (vy - 1.45 * vn * ny) * 0.65;
              if (-vn > 65 && tMs - lastBounceMs >= 85) {
                lastBounceMs = tMs;
                bounces.push({ x: round(x * 100) / 100, y: round(y * 100) / 100, tMs, speed: round(-vn * 10) / 10 });
              }
            }
            x = tank.x + nx * 16.5;
            y = tank.y - 10 + ny * 16.5;
          }
        }
      }
    }

    if (step % 2 === 0 || step === totalSteps) {
      trajectory.push({ x: round(x * 100) / 100, y: round(y * 100) / 100, tMs });
    }
  }

  const impact = { x: round(x * 100) / 100, y: round(y * 100) / 100, tMs: fuseDurationMs };
  return {
    trajectory,
    result: "impact",
    impact,
    bounces,
    fuseSeconds,
    fuseDurationMs
  };
}

/**
 * Simulates a scatter/cluster missile: flies along the aimed arc, then splits mid-air
 * into 5 smaller sub-missiles fanned symmetrically around the target impact zone.
 */
export function simulateScatterTrajectory(input: TrajectoryInput): ScatterTrajectoryResult {
  const worldWidth = input.worldWidth ?? WORLD_WIDTH;
  const worldHeight = input.worldHeight ?? WORLD_HEIGHT;
  const terrainStep = input.terrainStep ?? TERRAIN_STEP;
  const columns = resolveTerrainColumns(input.terrain, input.terrainColumns, worldHeight);
  const subStats = itemStats("scatter");

  const radians = (input.angle * Math.PI) / 180;
  const speed = 78 + input.power * 2.52;
  const dt = 1 / 30;

  // First trace carrier flight to find apex / impact timing so the split happens cleanly before hitting ground
  type KinStep = { x: number; y: number; vx: number; vy: number; tMs: number };
  const carrierSteps: KinStep[] = [];
  let x = input.start.x;
  let y = input.start.y;
  let vx = Math.cos(radians) * speed * input.facing;
  let vy = -Math.sin(radians) * speed;
  carrierSteps.push({ x, y, vx, vy, tMs: 0 });

  let apexStepIndex = -1;
  for (let step = 1; step <= 420; step += 1) {
    const prevX = x;
    const prevY = y;
    const prevVy = vy;
    vx += input.wind * dt;
    vy += input.gravity * dt;
    x += vx * dt;
    y += vy * dt;
    if (apexStepIndex === -1 && prevVy <= 0 && vy > 0) {
      apexStepIndex = step;
    }

    const segLen = Math.hypot(x - prevX, y - prevY);
    const segSamples = Math.max(1, Math.ceil(segLen / 2));
    let stopped = false;
    for (let s = 1; s <= segSamples; s += 1) {
      const m = s / segSamples;
      const sx = prevX + (x - prevX) * m;
      const sy = prevY + (y - prevY) * m;
      if (sx < 0 || sx > worldWidth || sy > worldHeight + 60) {
        stopped = true;
        break;
      }
      if (step > 4 && isSolidAt(columns, sx, sy, terrainStep, worldHeight)) {
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    carrierSteps.push({ x, y, vx, vy, tMs: round(step * dt * 1000) });
  }

  // Choose split step: cleanly on the descending leg (~44% down from apex) so 5 sub-missiles fan tightly around the target zone
  const fallbackSplit = Math.max(4, Math.floor(carrierSteps.length * 0.64));
  const preferredSplit = apexStepIndex > 4
    ? Math.min(carrierSteps.length - 1, apexStepIndex + Math.max(4, Math.floor((carrierSteps.length - apexStepIndex) * 0.44)))
    : fallbackSplit;
  const splitIdx = clamp(Math.min(preferredSplit, Math.max(4, carrierSteps.length - 2)), 0, Math.max(0, carrierSteps.length - 1));
  const splitState = carrierSteps[splitIdx] ?? carrierSteps[carrierSteps.length - 1]!;

  const carrierTrajectory: BattlePoint[] = [];
  for (let i = 0; i <= splitIdx; i += 1) {
    if (i === 0 || i === splitIdx || i % 2 === 0) {
      const st = carrierSteps[i]!;
      carrierTrajectory.push({ x: round(st.x * 100) / 100, y: round(st.y * 100) / 100, tMs: st.tMs });
    }
  }
  const splitPoint: BattlePoint = {
    x: round(splitState.x * 100) / 100,
    y: round(splitState.y * 100) / 100,
    tMs: splitState.tMs
  };

  // Spawn 5 symmetrically fanned sub-missiles centered around the aimed target trajectory
  const subShots: SubProjectileShot[] = [];
  const halfSpread = Math.floor(SCATTER_SUB_COUNT / 2); // 2 -> [-2, -1, 0, +1, +2]
  for (let offset = -halfSpread; offset <= halfSpread; offset += 1) {
    let sx = splitState.x;
    let sy = splitState.y;
    let svx = splitState.vx + offset * 24;
    let svy = splitState.vy - Math.abs(offset) * 6;
    const subTraj: BattlePoint[] = [{ x: round(sx * 100) / 100, y: round(sy * 100) / 100, tMs: splitState.tMs }];
    let subResult: "impact" | "miss" = "miss";
    let subImpact: BattlePoint | undefined;
    let subDirectHit: string | undefined;
    let subDirectCrateId: number | undefined;

    for (let step = 1; step <= 320; step += 1) {
      const pX = sx;
      const pY = sy;
      svx += input.wind * dt;
      svy += input.gravity * dt;
      sx += svx * dt;
      sy += svy * dt;

      const segLen = Math.hypot(sx - pX, sy - pY);
      const segSamples = Math.max(1, Math.ceil(segLen / 2));
      let hit = false;
      for (let s = 1; s <= segSamples; s += 1) {
        const m = s / segSamples;
        const cx = pX + (sx - pX) * m;
        const cy = pY + (sy - pY) * m;
        const cMs = splitState.tMs + round(((step - 1 + m) * dt) * 1000);
        if (cx < 0 || cx > worldWidth || cy > worldHeight + 60) {
          hit = true;
          break;
        }
        for (const tank of input.tanks) {
          if (tank.health <= 0 || (tank.playerId === input.shooterPlayerId && splitIdx + step < 14)) continue;
          if (Math.hypot(cx - tank.x, cy - (tank.y - 8)) <= 16) {
            subResult = "impact";
            subImpact = { x: round(cx * 100) / 100, y: round(cy * 100) / 100, tMs: cMs };
            subDirectHit = tank.playerId;
            subTraj.push(subImpact);
            hit = true;
            break;
          }
        }
        if (hit) break;
        if (input.crates) {
          for (const crate of input.crates) {
            if (Math.hypot(cx - crate.x, cy - crate.y) <= 17) {
              subResult = "impact";
              subImpact = { x: round(cx * 100) / 100, y: round(cy * 100) / 100, tMs: cMs };
              subDirectCrateId = crate.id;
              subTraj.push(subImpact);
              hit = true;
              break;
            }
          }
        }
        if (hit) break;
        if (isSolidAt(columns, cx, cy, terrainStep, worldHeight)) {
          subResult = "impact";
          subImpact = { x: round(cx * 100) / 100, y: round(cy * 100) / 100, tMs: cMs };
          subTraj.push(subImpact);
          hit = true;
          break;
        }
      }
      if (hit) break;
      if (step % 2 === 0) {
        subTraj.push({ x: round(sx * 100) / 100, y: round(sy * 100) / 100, tMs: splitState.tMs + round(step * dt * 1000) });
      }
    }

    subShots.push({
      trajectory: subTraj,
      result: subResult,
      ...(subImpact ? { impact: subImpact } : {}),
      ...(subDirectHit ? { directHitPlayerId: subDirectHit } : {}),
      ...(subDirectCrateId !== undefined ? { directHitCrateId: subDirectCrateId } : {}),
      explosionRadius: subStats.explosionRadius,
      maxDamage: subStats.maxDamage
    });
  }

  const centerSub = subShots[halfSpread];
  const anyImpactSub = centerSub?.impact ? centerSub : subShots.find((s) => s.impact);
  return {
    trajectory: carrierTrajectory,
    splitPoint,
    splitAtMs: splitState.tMs,
    subShots,
    result: anyImpactSub ? "impact" : "miss",
    ...(anyImpactSub?.impact ? { impact: anyImpactSub.impact } : {}),
    ...(anyImpactSub?.directHitPlayerId ? { directHitPlayerId: anyImpactSub.directHitPlayerId } : {})
  };
}

/**
 * Carves a 2D circular blast crater out of column-span terrain, cleanly splitting spans,
 * breaking through roofs into underground caverns, or punching all the way to the abyss.
 */
export function carveTerrainColumns(
  columns: TerrainColumn[],
  impact: BattlePoint,
  radius: number,
  height = WORLD_HEIGHT,
  step = TERRAIN_STEP
): TerrainColumn[] {
  return columns.map((column, index) => {
    const x = index * step;
    const dx = Math.abs(x - impact.x);
    if (dx >= radius || column.length === 0) return column.map(([t, b]) => [t, b] as TerrainSpan);
    const halfChord = Math.sqrt(Math.max(0, radius * radius - dx * dx)) * 0.86;
    const cutTop = impact.y - halfChord;
    const cutBottom = impact.y + halfChord;
    const carved = subtractIntervalFromColumn(column, cutTop, cutBottom);
    return normalizeColumn(carved, height);
  });
}

export function carveAndSettleTerrain(
  terrain: number[],
  impact: BattlePoint,
  radius: number,
  height = WORLD_HEIGHT,
  step = TERRAIN_STEP
): number[] {
  let next = terrain.map((surfaceY, index) => {
    const x = index * step;
    const dx = Math.abs(x - impact.x);
    if (dx >= radius) return surfaceY;
    const circleDepth = Math.sqrt(Math.max(0, radius * radius - dx * dx)) * 0.78;
    const craterFloor = impact.y + circleDepth;
    return clamp(Math.max(surfaceY, craterFloor), 0, height - 8);
  });

  for (let pass = 0; pass < 5; pass += 1) {
    const settled = [...next];
    for (let index = 1; index < next.length - 1; index += 1) {
      const left = next[index - 1] ?? next[index]!;
      const center = next[index]!;
      const right = next[index + 1] ?? center;
      const neighborAverage = (left + right) / 2;
      if (center - neighborAverage > 15) {
        settled[index] = center - Math.min(5, (center - neighborAverage - 15) * 0.22);
      } else if (neighborAverage - center > 22) {
        settled[index] = center + Math.min(3, (neighborAverage - center - 22) * 0.12);
      }
    }
    next = settled;
  }

  return next.map((value) => round(value * 10) / 10);
}

const AIRDROP_ITEM_POOL: readonly TankItem[] = [
  "grenade",
  "grenade",
  "scatter",
  "scatter",
  "megaBlast",
  "warhead",
  "scope"
];

/**
 * Selects safe, balanced supply airdrop landing spots:
 * - Never drops over abyss gaps, fragile thin crust, crater edges, or deep pits where crates would vanish.
 * - Keeps drops fair between players: prefers contested midfield when safe & reachable,
 *   or drops a balanced pair / alternates favored seat when the center is split by a chasm.
 */
export function selectAirdropPlan(input: {
  columns: TerrainColumn[];
  tanks: TankState[];
  existingCrates: SupplyCrate[];
  rngState: number;
  favoredSeat: 0 | 1;
  terrainStep?: number;
  worldWidth?: number;
  worldHeight?: number;
}): AirdropPlan | null {
  const step = input.terrainStep ?? TERRAIN_STEP;
  const worldWidth = input.worldWidth ?? WORLD_WIDTH;
  const worldHeight = input.worldHeight ?? WORLD_HEIGHT;
  const living = input.tanks.filter((t) => t.health > 0);
  if (living.length === 0) return null;
  if (input.existingCrates.length >= MAX_ACTIVE_CRATES) return null;

  let rng = input.rngState || 1;
  const rand = (): number => {
    const r = nextRandom(rng);
    rng = r.state;
    return r.value;
  };

  type SafeSpot = { x: number; y: number; index: number };
  const safeSpots: SafeSpot[] = [];
  const minCol = Math.ceil(64 / step);
  const maxCol = Math.floor((worldWidth - 64) / step);

  for (let i = minCol; i <= maxCol; i += 1) {
    const col = input.columns[i];
    if (!col || col.length === 0) continue;
    const [topY, bottomY] = col[0]!;
    // Must have solid ground well above abyss bottom and reasonably thick crust
    if (topY < 100 || topY > worldHeight - 40 || bottomY - topY < 24) continue;

    // Neighbors within ±16px must also be solid & relatively level so crate doesn't drop into a carved hole
    let neighborsSafe = true;
    for (const offset of [-2, -1, 1, 2]) {
      const nCol = input.columns[i + offset];
      if (!nCol || nCol.length === 0) {
        neighborsSafe = false;
        break;
      }
      const [nTop, nBottom] = nCol[0]!;
      if (Math.abs(nTop - topY) > 22 || nBottom - nTop < 18) {
        neighborsSafe = false;
        break;
      }
    }
    if (!neighborsSafe) continue;

    // Avoid dropping deep inside a narrow carved crater pit
    const leftRim = input.columns[Math.max(0, i - 4)]?.[0]?.[0];
    const rightRim = input.columns[Math.min(input.columns.length - 1, i + 4)]?.[0]?.[0];
    if (leftRim !== undefined && rightRim !== undefined) {
      const rimAvg = (leftRim + rightRim) / 2;
      if (topY - rimAvg > 28) continue;
    }

    const x = i * step;
    if (input.existingCrates.some((c) => Math.abs(c.x - x) < 56)) continue;
    if (living.some((t) => Math.abs(t.x - x) < 42)) continue;

    safeSpots.push({ x, y: round((topY - 12) * 10) / 10, index: i });
  }

  if (safeSpots.length === 0) return null;

  const pickItem = (): TankItem => AIRDROP_ITEM_POOL[Math.floor(rand() * AIRDROP_ITEM_POOL.length)] ?? "grenade";
  const direction: -1 | 1 = rand() < 0.5 ? 1 : -1;
  const planeY = round(56 + rand() * 34);

  const tank0 = living.find((t) => t.seat === 0) ?? living[0]!;
  const tank1 = living.find((t) => t.seat === 1);

  if (!tank1) {
    const chosen = safeSpots[Math.floor(rand() * safeSpots.length)]!;
    return {
      crates: [{ x: chosen.x, y: chosen.y, item: pickItem() }],
      direction,
      planeY,
      nextFavoredSeat: input.favoredSeat === 0 ? 1 : 0,
      rngState: rng
    };
  }

  // Case 1: Fair contested midfield safe spots (roughly equidistant to both tanks)
  const contested = safeSpots.filter((spot) => {
    const d0 = Math.abs(spot.x - tank0.x);
    const d1 = Math.abs(spot.x - tank1.x);
    return Math.abs(d0 - d1) <= 130;
  });

  if (contested.length > 0 && rand() < 0.65) {
    contested.sort((a, b) => {
      const diffA = Math.abs(Math.abs(a.x - tank0.x) - Math.abs(a.x - tank1.x));
      const diffB = Math.abs(Math.abs(b.x - tank0.x) - Math.abs(b.x - tank1.x));
      return diffA - diffB;
    });
    const topPool = contested.slice(0, Math.min(6, contested.length));
    const chosen = topPool[Math.floor(rand() * topPool.length)]!;
    return {
      crates: [{ x: chosen.x, y: chosen.y, item: pickItem() }],
      direction,
      planeY,
      nextFavoredSeat: input.favoredSeat === 0 ? 1 : 0,
      rngState: rng
    };
  }

  // Case 2: Balanced paired drop (1 crate reachable on each side at comparable distance)
  const canDropPair = input.existingCrates.length <= MAX_ACTIVE_CRATES - 2;
  const leftSpots = safeSpots.filter((s) => Math.abs(s.x - tank0.x) < Math.abs(s.x - tank1.x));
  const rightSpots = safeSpots.filter((s) => Math.abs(s.x - tank1.x) < Math.abs(s.x - tank0.x));

  if (canDropPair && leftSpots.length > 0 && rightSpots.length > 0) {
    const pickNear = (spots: SafeSpot[], tank: TankState): SafeSpot => {
      const sorted = [...spots].sort((a, b) => Math.abs(Math.abs(a.x - tank.x) - 110) - Math.abs(Math.abs(b.x - tank.x) - 110));
      const pool = sorted.slice(0, Math.min(5, sorted.length));
      return pool[Math.floor(rand() * pool.length)]!;
    };
    const spot0 = pickNear(leftSpots, tank0);
    const spot1 = pickNear(rightSpots, tank1);
    if (Math.abs(spot0.x - spot1.x) >= 64) {
      const sharedItem = pickItem();
      return {
        crates: [
          { x: spot0.x, y: spot0.y, item: sharedItem },
          { x: spot1.x, y: spot1.y, item: sharedItem }
        ],
        direction,
        planeY,
        nextFavoredSeat: input.favoredSeat === 0 ? 1 : 0,
        rngState: rng
      };
    }
  }

  // Case 3: Strictly alternate favored seat so neither player gains a systematic edge
  const favoredTank = input.favoredSeat === 0 ? tank0 : tank1;
  const sorted = [...safeSpots].sort((a, b) => Math.abs(Math.abs(a.x - favoredTank.x) - 110) - Math.abs(Math.abs(b.x - favoredTank.x) - 110));
  const pool = sorted.slice(0, Math.min(5, sorted.length));
  const chosen = pool[Math.floor(rand() * pool.length)]!;
  return {
    crates: [{ x: chosen.x, y: chosen.y, item: pickItem() }],
    direction,
    planeY,
    nextFavoredSeat: input.favoredSeat === 0 ? 1 : 0,
    rngState: rng
  };
}

export function spawnXForSeat(seat: number): number {
  return seat === 0 ? 152 : 848;
}

export function tankFacing(tank: Pick<TankState, "seat" | "facing">): -1 | 1 {
  if (tank.facing === -1 || tank.facing === 1) return tank.facing;
  return tank.seat === 0 ? 1 : -1;
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function hasUnclimbableWallAt(
  columns: TerrainColumn[],
  x: number,
  footY: number,
  step: number,
  maxClimbStep: number,
  headroom: number
): boolean {
  if (columns.length === 0) return false;
  const index = Math.round(clamp(x / step, 0, columns.length - 1));
  const column = columns[index];
  if (!column || column.length === 0) return false;
  for (const [top, bottom] of column) {
    // A span overlapping the tank's vertical clearance [footY - headroom, footY] whose top
    // rises above the maximum step-up height blocks horizontal movement.
    if (top < footY && bottom > footY - headroom && footY - top > maxClimbStep) {
      return true;
    }
  }
  return false;
}

function hasCeilingCollisionAt(
  columns: TerrainColumn[],
  x: number,
  supportY: number,
  step: number,
  maxClimbStep: number,
  headroom: number
): boolean {
  if (columns.length === 0) return false;
  const index = Math.round(clamp(x / step, 0, columns.length - 1));
  const column = columns[index];
  if (!column || column.length === 0) return false;
  const ceilingTop = supportY - headroom;
  for (const [top, bottom] of column) {
    // Skip the ground/slope span supporting the tank itself.
    if (top >= supportY - maxClimbStep && bottom >= supportY) continue;
    if (top < supportY && bottom > ceilingTop) {
      return true;
    }
  }
  return false;
}

function estimateSurfaceNormal(
  columns: TerrainColumn[],
  x: number,
  y: number,
  step: number,
  height: number
): { x: number; y: number } {
  let nx = 0;
  let ny = 0;
  const r = 6;
  const dirs = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
  ] as const;
  for (const [dx, dy] of dirs) {
    if (isSolidAt(columns, x + dx * r, y + dy * r, step, height)) {
      nx -= dx;
      ny -= dy;
    }
  }
  const len = Math.hypot(nx, ny);
  if (len < 0.01) return { x: 0, y: -1 };
  return { x: nx / len, y: ny / len };
}

function subtractIntervalFromColumn(column: TerrainColumn, cutTop: number, cutBottom: number): TerrainColumn {
  const result: TerrainColumn = [];
  for (const [top, bottom] of column) {
    if (cutBottom <= top || cutTop >= bottom) {
      result.push([top, bottom]);
      continue;
    }
    if (cutTop > top) {
      result.push([top, cutTop]);
    }
    if (cutBottom < bottom) {
      result.push([cutBottom, bottom]);
    }
  }
  return result;
}

function normalizeColumn(column: TerrainColumn, height: number): TerrainColumn {
  return column
    .map(([top, bottom]) => [round(clamp(top, 0, height) * 10) / 10, round(clamp(bottom, 0, height) * 10) / 10] as TerrainSpan)
    .filter(([top, bottom]) => bottom - top >= 5)
    .sort((a, b) => a[0] - b[0]);
}

function round(value: number): number {
  return Math.round(value);
}
