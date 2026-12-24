import { Option, Predicate, Schema } from "effect";

export interface TurnData {
  started: string;
  model: string | undefined;
  input: number | undefined;
  output: number | undefined;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  costSeen: boolean;
}

export const emptyTurn = (started: string): TurnData => ({
  started,
  model: undefined,
  input: undefined,
  output: undefined,
  cacheRead: undefined,
  cacheWrite: undefined,
  costSeen: false,
});

const Leaf = Schema.optional(Schema.Json);

const UsageUpdate = Schema.Struct({
  used: Leaf,
  size: Leaf,
  cost: Schema.optional(Schema.NullOr(Schema.Struct({ currency: Leaf, amount: Leaf }))),
  _meta: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        "_claude/model": Leaf,
        "cognition.ai/subagent_context": Leaf,
        "cognition.ai/inputTokens": Leaf,
        "cognition.ai/outputTokens": Leaf,
        "cognition.ai/cachedReadTokens": Leaf,
      }),
    ),
  ),
});
export type UsageUpdate = typeof UsageUpdate.Type;

export const readUpdate = Schema.decodeUnknownOption(UsageUpdate);

const integer = (value: Schema.Json | undefined) =>
  Predicate.isNumber(value) && Number.isInteger(value) ? value : undefined;

export const costTotal = (update: UsageUpdate) =>
  update.cost?.currency === "USD" && Predicate.isNumber(update.cost.amount)
    ? update.cost.amount
    : undefined;

export const contextOf = (update: UsageUpdate) => {
  const used = integer(update.used);
  const size = integer(update.size);
  return used === undefined || size === undefined ? undefined : { used, size };
};

// The adapter of Claude Code gives the model in _meta._claude/model.
export const claudeUpdate = (turn: TurnData, update: UsageUpdate) => {
  const { _meta: meta } = update;
  const model = meta?.["_claude/model"];
  if (Predicate.isString(model) && model !== "") {
    turn.model = model;
  }
};

const addTokens = (sum: number | undefined, value: Schema.Json | undefined) => {
  const tokens = integer(value);
  return tokens === undefined ? sum : (sum ?? 0) + tokens;
};

// Devin sends one usage_update for each model call, and a second copy of each with the key cognition.ai/subagent_context.
// Devin sends no cache write tokens and no model.
export const devinUpdate = (turn: TurnData, update: UsageUpdate) => {
  const { _meta: meta } = update;
  if (
    Predicate.isNotNullish(meta) &&
    Predicate.isNotUndefined(meta["cognition.ai/subagent_context"])
  ) {
    return;
  }
  turn.input = addTokens(turn.input, meta?.["cognition.ai/inputTokens"]);
  turn.output = addTokens(turn.output, meta?.["cognition.ai/outputTokens"]);
  turn.cacheRead = addTokens(turn.cacheRead, meta?.["cognition.ai/cachedReadTokens"]);
};

const ResultTokens = Schema.Struct({
  inputTokens: Schema.optional(Schema.NullOr(Schema.Int)),
  outputTokens: Schema.optional(Schema.NullOr(Schema.Int)),
  cachedReadTokens: Schema.optional(Schema.NullOr(Schema.Int)),
  cachedWriteTokens: Schema.optional(Schema.NullOr(Schema.Int)),
});

// The usage field of the result of session/prompt is a draft of ACP, and the adapter of Claude Code fills it.
export const claudeResult = (turn: TurnData, usage: Schema.Json | undefined) => {
  const tokens = Option.getOrUndefined(Schema.decodeUnknownOption(ResultTokens)(usage));
  if (tokens === undefined) {
    return;
  }
  turn.input = tokens.inputTokens ?? undefined;
  turn.output = tokens.outputTokens ?? undefined;
  turn.cacheRead = tokens.cachedReadTokens ?? undefined;
  turn.cacheWrite = tokens.cachedWriteTokens ?? undefined;
};

const CodexMeta = Schema.Struct({
  quota: Schema.Struct({
    model_usage: Schema.Array(Schema.Struct({ model: Schema.String })),
  }),
});

// _meta.quota.model_usage of the result of session/prompt is an extension of codex-acp.
export const codexModel = (turn: TurnData, meta: Schema.Json | undefined) => {
  const model = Option.getOrUndefined(Schema.decodeUnknownOption(CodexMeta)(meta))?.quota
    .model_usage[0]?.model;
  if (model !== undefined && model !== "") {
    turn.model = model;
  }
};
