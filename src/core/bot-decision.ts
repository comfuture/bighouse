import type { BotDecision, BotDifficulty, BotGameContext, GameAction, GameDefinition } from "./game";

type ClefBinding = {
  run(model: string, input: Record<string, unknown>, options: { signal: AbortSignal }): Promise<Record<string, unknown>>;
};

function actionOnly({ type, payload }: GameAction): GameAction {
  return { type, payload };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function rankMoves(ai: ClefBinding, decision: BotDecision) {
  const options = decision.choices.map((action, index) => ({ id: `move_${index}`, action }));
  const result = await ai.run("@cf/cloudflare/clef", {
    model: "clef",
    state: decision.state,
    questions: {
      ...(decision.verification && { strategy: { type: "choice", ...decision.verification.strategy } }),
      move: {
        type: "choice",
        instructions: decision.instructions,
        criteria: Object.fromEntries(options.map(({ id, action }) => [id, JSON.stringify(action)]))
      }
    }
  }, { signal: AbortSignal.timeout(8_000) });

  const answer = isRecord(result.answers) ? result.answers.move : undefined;
  if (!isRecord(answer) || !isRecord(answer.probabilities)) throw new Error("Missing Clef move probabilities");
  const { probabilities, choice } = answer;
  const ranked = options.map(({ id, action }) => {
    const probability = probabilities[id];
    if (typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new Error("Invalid Clef move probability");
    }
    return { action, probability, chosen: id === choice };
  });
  // Clef rounds probabilities. Honor its chosen move when the top scores tie.
  ranked.sort((a, b) => b.probability - a.probability || Number(b.chosen) - Number(a.chosen));
  if (!ranked[0]?.probability) throw new Error("Empty Clef move distribution");
  const strategy = isRecord(result.answers) && isRecord(result.answers.strategy) ? result.answers.strategy.choice : undefined;
  return {
    moves: ranked.slice(0, 3).map(({ action }) => actionOnly(action)),
    strategy: typeof strategy === "string" && decision.verification && Object.hasOwn(decision.verification.strategy.criteria, strategy)
      ? strategy : undefined
  };
}

const defaultProbabilities = { high: [1, 0, 0], medium: [0.8, 0.2, 0], low: [0.4, 0.4, 0.2] } as const;

function sampleRank(difficulty: BotDifficulty, probabilities: readonly [number, number, number] = defaultProbabilities[difficulty]): number {
  const [first, second] = probabilities;
  if (first === 1) return 0;
  const roll = Math.random();
  if (roll < first) return 0;
  return roll < first + second ? 1 : 2;
}

export async function selectBotMove(
  ai: ClefBinding,
  definition: GameDefinition,
  context: BotGameContext
): Promise<GameAction | null | undefined> {
  if (!definition.getBotDecision) return definition.selectBotAction?.(context);
  const decision = definition.getBotDecision(context);
  if (!decision || decision.choices.length === 0) return null;
  if (decision.choices.length === 1) return actionOnly(decision.choices[0]!);
  let proposals: GameAction[] = [];
  let strategy: string | undefined;
  try {
    const result = await rankMoves(ai, decision);
    proposals = result.moves;
    strategy = result.strategy;
  } catch (error) {
    console.warn("Clef bot decision unavailable", { gameId: definition.gameId, message: String(error) });
    if (!decision.verification) return definition.selectBotAction?.(context, decision.choices) ?? actionOnly(decision.choices[0]!);
  }
  const ranked = decision.verification?.rank(proposals, strategy) ?? proposals;
  if (!ranked.length) return null;
  return ranked[Math.min(sampleRank(context.difficulty, decision.verification?.rankProbabilities), ranked.length - 1)];
}
