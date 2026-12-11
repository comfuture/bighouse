import { describe, expect, it } from "vitest";
import {
  BOUNCY_LADDER_CLEARANCE_TILES,
  createEmptyStage,
  MAX_BOUNCY_PLATFORM_WIDTH_TILES,
  upsertEntity,
  validateNormalizedStage
} from "../src/map-schema";
import { ALL_STAGES } from "../src/stages/index";

function makeBaseStage() {
  const stage = createEmptyStage({
    id: "test-bouncy",
    stageNumber: 1,
    name: "테스트",
    recommendedMinLevel: 1,
    recommendedMaxLevel: 2,
    minEntryLevel: 1,
    themeId: "sunny_meadow",
    nextStageId: null,
    prevStageId: null,
    widthTiles: 40,
    heightTiles: 18
  });
  stage.spawn = { x: 2, y: 15 };
  upsertEntity(stage.layers.platforms, { id: "g", x: 0, y: 15, w: 40, h: 3, oneWay: false, kind: "sunny_meadow" });
  return stage;
}

describe("@bighouse/sunny-meadow bouncy platform placement rules", () => {
  it("enforces width, ladder clearance, and grounded-item clearance across all 10 stages", () => {
    for (const stage of ALL_STAGES) {
      const result = validateNormalizedStage(stage);
      expect(result.errors, `${stage.meta.id} errors`).toEqual([]);
      expect(result.warnings, `${stage.meta.id} warnings`).toEqual([]);
      expect(result.valid, `${stage.meta.id} valid`).toBe(true);

      const bouncyPlats = stage.layers.platforms.allIds
        .map((id) => stage.layers.platforms.byId[id]!)
        .filter((p) => p.surface === "bouncy");
      expect(bouncyPlats.length, `${stage.meta.id} should still include localized bouncy pads`).toBeGreaterThan(0);
      for (const p of bouncyPlats) {
        expect(p.w, `${stage.meta.id}:${p.id} width`).toBeLessThanOrEqual(MAX_BOUNCY_PLATFORM_WIDTH_TILES);
      }
    }
  });

  it("rejects bouncy platforms wider than MAX_BOUNCY_PLATFORM_WIDTH_TILES and contiguous wide bouncy spans", () => {
    const wide = makeBaseStage();
    upsertEntity(wide.layers.platforms, {
      id: "too_wide",
      x: 10,
      y: 12,
      w: MAX_BOUNCY_PLATFORM_WIDTH_TILES + 2,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    const resWide = validateNormalizedStage(wide);
    expect(resWide.valid).toBe(false);
    expect(resWide.errors.some((e) => e.includes("exceeds max"))).toBe(true);

    const chained = makeBaseStage();
    upsertEntity(chained.layers.platforms, {
      id: "b_left",
      x: 10,
      y: 12,
      w: 3,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    upsertEntity(chained.layers.platforms, {
      id: "b_right",
      x: 13,
      y: 12,
      w: 2,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    const resChain = validateNormalizedStage(chained);
    expect(resChain.valid).toBe(false);
    expect(resChain.errors.some((e) => e.includes("contiguous bouncy span"))).toBe(true);
  });

  it("rejects bouncy platforms meeting or sitting within clearance of a ladder", () => {
    const stage = makeBaseStage();
    upsertEntity(stage.layers.platforms, { id: "upper", x: 6, y: 11, w: 8, h: 1, oneWay: true, kind: "sunny_meadow" });
    upsertEntity(stage.layers.ladders, { id: "lad1", x: 10, y: 11, h: 4 }); // ladder center x = 10.5
    upsertEntity(stage.layers.platforms, {
      id: "bad_pad",
      x: 10.5 + BOUNCY_LADDER_CLEARANCE_TILES - 0.5,
      y: 15,
      w: 2,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    const res = validateNormalizedStage(stage);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("too close to ladder"))).toBe(true);
  });

  it("rejects grounded items sitting on a bouncy pad while allowing high mid-air bounce-arc coins", () => {
    const bad = makeBaseStage();
    upsertEntity(bad.layers.platforms, {
      id: "pad1",
      x: 10,
      y: 13,
      w: 3,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    // Grounded item sits at surfaceY - 1 = 12
    upsertEntity(bad.layers.itemSpawns, { id: "grounded_coin", templateId: "star_coin", x: 11, y: 12 });
    const resBad = validateNormalizedStage(bad);
    expect(resBad.valid).toBe(false);
    expect(resBad.errors.some((e) => e.includes("sits directly on bouncy platform"))).toBe(true);

    // Mid-air coin 3 tiles above pad (y = 10) is valid and fun to grab mid-bounce
    const good = makeBaseStage();
    upsertEntity(good.layers.platforms, {
      id: "pad1",
      x: 10,
      y: 13,
      w: 3,
      h: 1,
      oneWay: true,
      kind: "sunny_meadow",
      surface: "bouncy"
    });
    upsertEntity(good.layers.itemSpawns, { id: "air_coin", templateId: "star_coin", x: 11, y: 10 });
    const resGood = validateNormalizedStage(good);
    expect(resGood.valid).toBe(true);
  });
});
