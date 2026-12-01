import { Schema, SchemaGetter } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", {
  error: Schema.String,
}) {}

// The body of a 400 is {"error": message}, as the body of each other error of the API.
export const BadRequestBody = Schema.Struct({ error: Schema.String }).pipe(
  Schema.decodeTo(BadRequest, {
    decode: SchemaGetter.transform(({ error }): typeof BadRequest.Encoded => ({
      _tag: "BadRequest",
      error,
    })),
    encode: SchemaGetter.transform(({ error }) => ({ error })),
  }),
  HttpApiSchema.status(400),
);

// A query that fails its Schema is a BadRequest.
export class QueryErrors extends HttpApiMiddleware.Service<QueryErrors>()(
  "mobius/server/api/Usage/QueryErrors",
  { error: BadRequestBody },
) {}

const Strings = Schema.optional(Schema.Array(Schema.String));

const period = {
  from: Schema.DateTimeUtcFromString,
  to: Schema.DateTimeUtcFromString,
};

export const UsageQuery = {
  ...period,
  tz: Schema.optional(Schema.String),
  harness: Strings,
  model: Strings,
  modelVersion: Strings,
  effort: Strings,
  role: Strings,
  repository: Strings,
  group: Schema.optional(
    Schema.Array(
      Schema.Literals(["harness", "model", "modelVersion", "effort", "role", "repository"]),
    ),
  ),
};

export const SkillQuery = {
  ...period,
  harness: Strings,
  role: Strings,
  repository: Strings,
  source: Strings,
  group: Schema.optional(
    Schema.Array(Schema.Literals(["harness", "role", "repository", "source"])),
  ),
};

export const QualityQuery = {
  ...period,
  tz: Schema.optional(Schema.String),
  harness: Strings,
  model: Strings,
  effort: Strings,
  repository: Strings,
  group: Schema.optional(
    Schema.Array(Schema.Literals(["harness", "model", "effort", "repository"])),
  ),
};

const Group = Schema.Array(Schema.String);
const Count = Schema.NullOr(Schema.Number);

export const UsageValues = Schema.Struct({
  sessions: Schema.Number,
  contextMax: Count,
  contextMaxSize: Count,
  contextMean: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  cacheWriteTokens: Count,
  costUsd: Count,
});

export const UsageOptions = Schema.Struct({
  harnesses: Schema.Array(Schema.String),
  models: Schema.Array(Schema.String),
  modelVersions: Schema.Array(Schema.String),
  efforts: Schema.Array(Schema.String),
  roles: Schema.Array(Schema.String),
  repositories: Schema.Array(Schema.String),
});

export const Usage = Schema.Struct({
  totals: UsageValues,
  days: Schema.Array(Schema.Struct({ day: Schema.String, group: Group, values: UsageValues })),
  groups: Schema.Array(Schema.Struct({ group: Group, values: UsageValues })),
  options: UsageOptions,
});

export const TimeStat = Schema.Struct({
  kind: Schema.Literals(["step", "state"]),
  name: Schema.String,
  count: Schema.Number,
  totalSeconds: Schema.Number,
  meanSeconds: Schema.Number,
  results: Schema.Array(Schema.Struct({ result: Schema.String, count: Schema.Number })),
});

export const UsageTimes = Schema.Struct({
  totals: Schema.Array(TimeStat),
  days: Schema.Array(
    Schema.Struct({ day: Schema.String, group: Group, stats: Schema.Array(TimeStat) }),
  ),
  groups: Schema.Array(Schema.Struct({ group: Group, stats: Schema.Array(TimeStat) })),
  options: UsageOptions,
});

export const SkillUsage = Schema.Struct({
  totals: Schema.Struct({ uses: Schema.Number, skills: Schema.Number, sessions: Schema.Number }),
  rows: Schema.Array(
    Schema.Struct({
      skill: Schema.String,
      source: Schema.Literals(["mobius", "harness"]),
      group: Group,
      uses: Schema.Number,
      had: Schema.Number,
      used: Schema.Number,
    }),
  ),
  options: Schema.Struct({
    harnesses: Schema.Array(Schema.String),
    roles: Schema.Array(Schema.String),
    repositories: Schema.Array(Schema.String),
    sources: Schema.Array(Schema.String),
  }),
});

export const QualityValues = Schema.Struct({
  tasks: Schema.Number,
  merged: Schema.Number,
  reviewRounds: Schema.Number,
  fixRounds: Schema.Number,
  needsHuman: Schema.Number,
  questions: Schema.Number,
  workSeconds: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  cacheWriteTokens: Count,
  costUsd: Count,
});

export const Quality = Schema.Struct({
  totals: QualityValues,
  days: Schema.Array(Schema.Struct({ day: Schema.String, group: Group, values: QualityValues })),
  groups: Schema.Array(Schema.Struct({ group: Group, values: QualityValues })),
  options: Schema.Struct({
    harnesses: Schema.Array(Schema.String),
    models: Schema.Array(Schema.String),
    efforts: Schema.Array(Schema.String),
    repositories: Schema.Array(Schema.String),
  }),
});

const Envelope = <S extends Schema.Top>(data: S) => Schema.Struct({ data });

const errors = [BadRequestBody, DatabaseError];

export class UsageApiGroup extends HttpApiGroup.make("usage")
  .add(
    HttpApiEndpoint.get("usage", "/api/usage", {
      query: UsageQuery,
      success: Envelope(Usage),
      error: errors,
    }),
    HttpApiEndpoint.get("times", "/api/usage/times", {
      query: UsageQuery,
      success: Envelope(UsageTimes),
      error: errors,
    }),
    HttpApiEndpoint.get("skills", "/api/usage/skills", {
      query: SkillQuery,
      success: Envelope(SkillUsage),
      error: errors,
    }),
    HttpApiEndpoint.get("quality", "/api/usage/quality", {
      query: QualityQuery,
      success: Envelope(Quality),
      error: errors,
    }),
  )
  .middleware(QueryErrors) {}
