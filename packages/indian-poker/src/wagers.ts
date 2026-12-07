/** Concrete wager sizes offered at the table, capped at the player's remaining stack. */
export function quickWagers(ante: number, pot: number, limit: number) {
  const presets = [
    { label: "Ante", amount: ante },
    { label: "½ Pot", amount: Math.round(pot / 2) },
    { label: "Pot", amount: pot },
    { label: "All In", amount: limit }
  ];
  const seen = new Set<number>();
  return presets
    .map((preset) => ({ ...preset, amount: Math.max(1, Math.min(preset.amount, limit)) }))
    .filter(({ amount }) => {
      if (seen.has(amount)) return false;
      seen.add(amount);
      return true;
    });
}
