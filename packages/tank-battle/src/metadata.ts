import type { GameMetadata } from "@bighouse/game-sdk/server";

export const baseGameMetadata = {
  gameId: "tank-battle",
  adapterKey: "tank-battle",
  displayName: "Tank Battle",
  description: "Turn-based artillery combat with mobile tanks, cliffs & underground caverns, timed grenades, scatter missiles, and supply airdrops.",
  minPlayers: 2,
  maxPlayers: 2,
  category: "action"
} satisfies GameMetadata;
