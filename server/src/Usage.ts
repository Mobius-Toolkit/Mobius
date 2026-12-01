import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
  Schema,
} from "effect";
import { sumAll } from "effect/Number";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  BadRequest,
  type Quality,
  type QualityQuery,
  type SkillQuery,
  type SkillUsage,
  type UsageQuery,
  type UsageTimes,
  type Usage as UsageBody,
} from "./api/Usage.ts";
import { endedTasksSql } from "./endedTasksSql.ts";
import { distinct, groupOf, nonEmpty, passes, summarize } from "./Grouping.ts";

type Fields = Schema.Struct.Fields;
type Query<F extends Fields> = Schema.Struct.Type<F>;

const Bounds = Schema.Struct({ after: Schema.String, before: Schema.String });
const Time = Schema.DateTimeUtcFromString;
const OptionalString = Schema.NullOr(Schema.String);
const OptionalNumber = Schema.NullOr(Schema.Number);

const TurnRow = Schema.Struct({
  session: Schema.Number,
  startedAt: Time,
  harness: Schema.String,
  model: Schema.String,
  reportedModel: OptionalString,
  effort: OptionalString,
  role: Schema.String,
  repository: Schema.String,
  inputTokens: OptionalNumber,
  outputTokens: OptionalNumber,
  cacheReadTokens: OptionalNumber,
  cacheWriteTokens: OptionalNumber,
  costUsd: OptionalNumber,
  contextUsed: OptionalNumber,
  contextSize: OptionalNumber,
});

const StepRow = Schema.Struct({
  kind: Schema.String,
  session: OptionalNumber,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: OptionalString,
  startedAt: Time,
  endedAt: Time,
  result: OptionalString,
});

const StateRow = Schema.Struct({
  state: Schema.String,
  session: OptionalNumber,
  repository: Schema.String,
  role: OptionalString,
  harness: OptionalString,
  model: OptionalString,
  effort: OptionalString,
  startedAt: Time,
  endedAt: Time,
});

const ReportedModelRow = Schema.Struct({ session: Schema.Number, reportedModel: Schema.String });

const SkillRow = Schema.Struct({
  session: Schema.Number,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  skill: Schema.String,
  source: Schema.Literals(["mobius", "harness"]),
  used: Schema.BooleanFromBit,
  at: Time,
});

const TaskRow = Schema.Struct({
  repository: Schema.String,
  endedAt: Time,
  harness: OptionalString,
  model: OptionalString,
  effort: OptionalString,
  workingStartedAt: Schema.NullOr(Time),
  needsHuman: Schema.Number,
  questions: Schema.Number,
  reviewRounds: Schema.Number,
  implementerSessions: Schema.Number,
  inputTokens: OptionalNumber,
  outputTokens: OptionalNumber,
  cacheReadTokens: OptionalNumber,
  cacheWriteTokens: OptionalNumber,
  costUsd: OptionalNumber,
  merged: Schema.Number,
});

const usageFields = ["harness", "model", "modelVersion", "effort", "role", "repository"] as const;
const skillFields = ["harness", "role", "repository", "source"] as const;
const qualityFields = ["harness", "model", "effort", "repository"] as const;

// A time that the text compare of the store reads at a whole second. A row time has a variable number of fraction
// digits, so the bounds of the store query reach one second beyond the period, and the code filters the rows.
const bound = (time: DateTime.Utc, seconds: number) =>
  DateTime.formatIso(DateTime.add(time, { seconds })).replace(/\.\d+Z$/, "Z");

const boundsOf = (query: { readonly from: DateTime.Utc; readonly to: DateTime.Utc }) => ({
  after: bound(query.from, -1),
  before: bound(query.to, 1),
});

const inPeriod = (
  time: DateTime.Utc,
  query: { readonly from: DateTime.Utc; readonly to: DateTime.Utc },
) => DateTime.isGreaterThanOrEqualTo(time, query.from) && DateTime.isLessThan(time, query.to);

const dayOf = (tz: string | undefined) => {
  if (tz === undefined || tz === "") {
    return Effect.succeed(DateTime.formatIsoDateUtc);
  }
  return Option.match(DateTime.zoneMakeNamed(tz), {
    onNone: () =>
      Effect.fail(new BadRequest({ error: `The time zone ${tz} is not an IANA name.` })),
    onSome: (zone) =>
      Effect.succeed((time: DateTime.Utc) => DateTime.formatIsoDate(DateTime.setZone(time, zone))),
  });
};

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

const sumOf = (values: ReadonlyArray<number | null>) => {
  const present = Arr.filter(values, Predicate.isNotNull);
  return present.length === 0 ? null : sumAll(present);
};

const meanOf = (values: ReadonlyArray<number | null>) => {
  const present = Arr.filter(values, Predicate.isNotNull);
  return present.length === 0 ? null : sumAll(present) / present.length;
};

const seconds = (from: DateTime.Utc, to: DateTime.Utc) =>
  (DateTime.toEpochMillis(to) - DateTime.toEpochMillis(from)) / 1000;

type Turn = typeof TurnRow.Type;

const usageValues = (rows: ReadonlyArray<Turn>) => {
  const firsts = Arr.dedupeWith(rows, (a, b) => a.session === b.session);
  let contextSum = 0;
  let contexts = 0;
  let max: { readonly used: number; readonly size: number | null } | undefined;
  for (const row of firsts) {
    if (row.contextUsed !== null) {
      contexts += 1;
      contextSum += row.contextUsed;
      if (max === undefined || row.contextUsed > max.used) {
        max = { used: row.contextUsed, size: row.contextSize };
      }
    }
  }
  return {
    sessions: firsts.length,
    contextMax: max?.used ?? null,
    contextMaxSize: max?.size ?? null,
    contextMean:
      contexts === 0 ? null : Math.trunc((contextSum + Math.trunc(contexts / 2)) / contexts),
    inputTokens: sumOf(rows.map((row) => row.inputTokens)),
    outputTokens: sumOf(rows.map((row) => row.outputTokens)),
    cacheReadTokens: sumOf(rows.map((row) => row.cacheReadTokens)),
    cacheWriteTokens: sumOf(rows.map((row) => row.cacheWriteTokens)),
    costUsd: sumOf(rows.map((row) => row.costUsd)),
  };
};

// A step row or a task state row. A task state row has no session when its task has no Implementer session.
interface TimeRow {
  readonly kind: "step" | "state";
  readonly name: string;
  readonly repository: string;
  readonly role: string;
  readonly harness: string;
  readonly model: string;
  readonly modelVersion: string;
  readonly effort: string;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc;
  readonly result: string;
}

const timeStats = (rows: ReadonlyArray<TimeRow>) =>
  Object.values(Arr.groupBy(rows, (row) => JSON.stringify([row.kind, row.name])))
    .map((set) => {
      const total = sumAll(set.map((row) => seconds(row.startedAt, row.endedAt)));
      const results = Object.entries(
        Arr.groupBy(
          set.filter((row) => row.result !== ""),
          (row) => row.result,
        ),
      ).map(([result, resultRows]) => ({ result, count: resultRows.length }));
      return {
        kind: set[0].kind,
        name: set[0].name,
        count: set.length,
        totalSeconds: total,
        meanSeconds: total / set.length,
        results: Arr.sort(
          results,
          Order.mapInput(Order.String, (item: (typeof results)[number]) => item.result),
        ),
      };
    })
    .toSorted(
      Order.combine(
        Order.mapInput(Order.String, (stat) => stat.kind),
        Order.mapInput(Order.String, (stat) => stat.name),
      ),
    );

interface SkillCount {
  readonly skill: string;
  readonly source: "mobius" | "harness";
  readonly group: ReadonlyArray<string>;
  readonly uses: number;
  readonly had: number;
  readonly used: number;
}

interface QualityTask {
  readonly merged: boolean;
  readonly reviewRounds: number;
  readonly fixRounds: number;
  readonly needsHuman: number;
  readonly questions: number;
  readonly workSeconds: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly costUsd: number | null;
}

const average = (values: ReadonlyArray<number>) =>
  values.length === 0 ? 0 : sumAll(values) / values.length;

const qualityValues = (tasks: ReadonlyArray<QualityTask>) => ({
  tasks: tasks.length,
  merged: tasks.filter((task) => task.merged).length,
  reviewRounds: average(tasks.map((task) => task.reviewRounds)),
  fixRounds: average(tasks.map((task) => task.fixRounds)),
  needsHuman: average(tasks.map((task) => task.needsHuman)),
  questions: average(tasks.map((task) => task.questions)),
  workSeconds: meanOf(tasks.map((task) => task.workSeconds)),
  inputTokens: meanOf(tasks.map((task) => task.inputTokens)),
  outputTokens: meanOf(tasks.map((task) => task.outputTokens)),
  cacheReadTokens: meanOf(tasks.map((task) => task.cacheReadTokens)),
  cacheWriteTokens: meanOf(tasks.map((task) => task.cacheWriteTokens)),
  costUsd: meanOf(tasks.map((task) => task.costUsd)),
});

export class Usage extends Context.Service<
  Usage,
  {
    usage(
      query: Query<typeof UsageQuery>,
    ): Effect.Effect<typeof UsageBody.Type, BadRequest | DatabaseError>;
    times(
      query: Query<typeof UsageQuery>,
    ): Effect.Effect<typeof UsageTimes.Type, BadRequest | DatabaseError>;
    skills(query: Query<typeof SkillQuery>): Effect.Effect<typeof SkillUsage.Type, DatabaseError>;
    quality(
      query: Query<typeof QualityQuery>,
    ): Effect.Effect<typeof Quality.Type, BadRequest | DatabaseError>;
  }
>()("mobius/server/Usage") {
  static readonly layer = Layer.effect(
    Usage,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const listTurns = SqlSchema.findAll({
        Request: Bounds,
        Result: TurnRow,
        execute: ({ after, before }) => sql`
          SELECT t.session AS session, t.started_at AS startedAt, t.harness AS harness, t.model AS model,
                 t.reported_model AS reportedModel, t.effort AS effort, t.role AS role,
                 t.repository AS repository, t.input_tokens AS inputTokens,
                 t.output_tokens AS outputTokens, t.cache_read_tokens AS cacheReadTokens,
                 t.cache_write_tokens AS cacheWriteTokens, t.cost_usd AS costUsd,
                 s.context_used AS contextUsed, s.context_size AS contextSize
          FROM turn_usage t
          LEFT JOIN sessions s ON s.id = t.session
          WHERE t.started_at >= ${after} AND t.started_at < ${before}
          ORDER BY t.id`,
      });

      const listSteps = SqlSchema.findAll({
        Request: Bounds,
        Result: StepRow,
        execute: ({ after, before }) => sql`
          SELECT kind, session, repository, role, harness, model, effort,
                 started_at AS startedAt, ended_at AS endedAt, result
          FROM step_times
          WHERE started_at >= ${after} AND started_at < ${before}
          ORDER BY id`,
      });

      const listStates = SqlSchema.findAll({
        Request: Bounds,
        Result: StateRow,
        execute: ({ after, before }) => sql`
          SELECT state, session, repository, role, harness, model, effort,
                 started_at AS startedAt, ended_at AS endedAt
          FROM task_states
          WHERE started_at >= ${after} AND started_at < ${before}
          ORDER BY id`,
      });

      const listReportedModels = SqlSchema.findAll({
        Request: Bounds,
        Result: ReportedModelRow,
        execute: ({ after, before }) => sql`
          SELECT session, reported_model AS reportedModel FROM turn_usage
          WHERE id IN (
              SELECT MAX(id) FROM turn_usage
              WHERE reported_model IS NOT NULL AND session IN (
                  SELECT step_times.session FROM step_times
                  WHERE step_times.started_at >= ${after} AND step_times.started_at < ${before}
                  UNION
                  SELECT task_states.session FROM task_states
                  WHERE task_states.started_at >= ${after} AND task_states.started_at < ${before}
              )
              GROUP BY session
          )`,
      });

      const listSkillRows = SqlSchema.findAll({
        Request: Bounds,
        Result: SkillRow,
        execute: ({ after, before }) => sql`
          SELECT session, repository, role, harness, skill, source, 1 AS used, used_at AS at
          FROM skill_uses
          WHERE used_at >= ${after} AND used_at < ${before}
          UNION ALL
          SELECT session, repository, role, harness, skill, 'mobius' AS source, 0 AS used, copied_at AS at
          FROM session_skills
          WHERE copied_at >= ${after} AND copied_at < ${before}`,
      });

      const listEndedTasks = SqlSchema.findAll({
        Request: Schema.Void,
        Result: TaskRow,
        execute: () => sql.unsafe(endedTasksSql),
      });

      const usage = Effect.fn("Usage.usage")(
        function* (query: Query<typeof UsageQuery>) {
          const dayOfTime = yield* dayOf(query.tz);
          const turns = (yield* listTurns(boundsOf(query))).filter((row) =>
            inPeriod(row.startedAt, query),
          );
          const kept = turns.filter(
            (row) =>
              passes(query.harness, row.harness) &&
              passes(query.model, row.model) &&
              passes(query.modelVersion, row.reportedModel ?? "") &&
              passes(query.effort, row.effort ?? "") &&
              passes(query.role, row.role) &&
              passes(query.repository, row.repository),
          );
          const { totals, days, groups } = summarize(kept, {
            day: (row) => dayOfTime(row.startedAt),
            group: (row) =>
              groupOf(query.group, usageFields, {
                harness: row.harness,
                model: row.model,
                modelVersion: row.reportedModel ?? "",
                effort: row.effort ?? "",
                role: row.role,
                repository: row.repository,
              }),
            values: usageValues,
          });
          return {
            totals,
            days,
            groups,
            options: {
              harnesses: distinct(turns.map((row) => row.harness)),
              models: distinct(turns.map((row) => row.model)),
              modelVersions: distinct(nonEmpty(turns.map((row) => row.reportedModel ?? ""))),
              efforts: distinct(nonEmpty(turns.map((row) => row.effort ?? ""))),
              roles: distinct(turns.map((row) => row.role)),
              repositories: distinct(turns.map((row) => row.repository)),
            },
          };
        },
        Effect.catchTag(["SqlError", "SchemaError"], databaseError),
      );

      const times = Effect.fn("Usage.times")(
        function* (query: Query<typeof UsageQuery>) {
          const dayOfTime = yield* dayOf(query.tz);
          const bounds = boundsOf(query);
          const steps = yield* listSteps(bounds);
          const states = yield* listStates(bounds);
          const reported = yield* listReportedModels(bounds);
          const modelVersions = new Map(reported.map((row) => [row.session, row.reportedModel]));
          const modelVersionOf = (session: number | null) =>
            session === null ? "" : (modelVersions.get(session) ?? "");

          const rows = [
            ...steps.map((step): TimeRow => ({
              kind: "step",
              name: step.kind,
              repository: step.repository,
              role: step.role,
              harness: step.harness,
              model: step.model,
              modelVersion: modelVersionOf(step.session),
              effort: step.effort ?? "",
              startedAt: step.startedAt,
              endedAt: step.endedAt,
              result: step.result ?? "success",
            })),
            ...states.map((state): TimeRow => ({
              kind: "state",
              name: state.state,
              repository: state.repository,
              role: state.role ?? "",
              harness: state.harness ?? "",
              model: state.model ?? "",
              modelVersion: modelVersionOf(state.session),
              effort: state.effort ?? "",
              startedAt: state.startedAt,
              endedAt: state.endedAt,
              result: "",
            })),
          ].filter((row) => inPeriod(row.startedAt, query));
          const kept = rows.filter(
            (row) =>
              passes(query.harness, row.harness) &&
              passes(query.model, row.model) &&
              passes(query.modelVersion, row.modelVersion) &&
              passes(query.effort, row.effort) &&
              passes(query.role, row.role) &&
              passes(query.repository, row.repository),
          );
          const { totals, days, groups } = summarize(kept, {
            day: (row) => dayOfTime(row.startedAt),
            group: (row) => groupOf(query.group, usageFields, row),
            values: timeStats,
          });
          return {
            totals,
            days: days.map(({ values, ...day }) => ({ ...day, stats: values })),
            groups: groups.map(({ values, ...group }) => ({ ...group, stats: values })),
            options: {
              harnesses: distinct(nonEmpty(rows.map((row) => row.harness))),
              models: distinct(nonEmpty(rows.map((row) => row.model))),
              modelVersions: distinct(nonEmpty(rows.map((row) => row.modelVersion))),
              efforts: distinct(nonEmpty(rows.map((row) => row.effort))),
              roles: distinct(nonEmpty(rows.map((row) => row.role))),
              repositories: distinct(nonEmpty(rows.map((row) => row.repository))),
            },
          };
        },
        Effect.catchTag(["SqlError", "SchemaError"], databaseError),
      );

      const skills = Effect.fn("Usage.skills")(
        function* (query: Query<typeof SkillQuery>) {
          const rows = (yield* listSkillRows(boundsOf(query))).filter((row) =>
            inPeriod(row.at, query),
          );
          const kept = rows.filter(
            (row) =>
              passes(query.harness, row.harness) &&
              passes(query.role, row.role) &&
              passes(query.repository, row.repository) &&
              passes(query.source, row.source),
          );
          const groupOfRow = (row: (typeof rows)[number]) => groupOf(query.group, skillFields, row);
          const used = kept.filter((row) => row.used);
          const bySkill = Object.values(
            Arr.groupBy(kept, (row) => JSON.stringify([row.skill, row.source, groupOfRow(row)])),
          ).map((set): SkillCount => ({
            skill: set[0].skill,
            source: set[0].source,
            group: groupOfRow(set[0]),
            uses: set.filter((row) => row.used).length,
            had: Arr.dedupe(set.filter((row) => !row.used).map((row) => row.session)).length,
            used: Arr.dedupe(set.filter((row) => row.used).map((row) => row.session)).length,
          }));
          return {
            totals: {
              uses: used.length,
              skills: Arr.dedupe(kept.map((row) => row.skill)).length,
              sessions: Arr.dedupe(used.map((row) => row.session)).length,
            },
            rows: Arr.sort(
              bySkill,
              Order.combineAll<SkillCount>([
                Order.mapInput(Order.flip(Order.Number), (row) => row.uses),
                Order.mapInput(Order.flip(Order.Number), (row) => row.had),
                Order.mapInput(Order.String, (row) => row.skill),
                Order.mapInput(Order.String, (row) => row.source),
                Order.mapInput(Order.Array(Order.String), (row) => row.group),
              ]),
            ),
            options: {
              harnesses: distinct(rows.map((row) => row.harness)),
              roles: distinct(rows.map((row) => row.role)),
              repositories: distinct(rows.map((row) => row.repository)),
              sources: distinct(rows.map((row) => row.source)),
            },
          };
        },
        Effect.catchTag(["SqlError", "SchemaError"], databaseError),
      );

      const quality = Effect.fn("Usage.quality")(
        function* (query: Query<typeof QualityQuery>) {
          const dayOfTime = yield* dayOf(query.tz);
          const rows = (yield* listEndedTasks()).filter((row) => inPeriod(row.endedAt, query));
          const kept = rows.filter(
            (row) =>
              passes(query.harness, row.harness ?? "") &&
              passes(query.model, row.model ?? "") &&
              passes(query.effort, row.effort ?? "") &&
              passes(query.repository, row.repository),
          );
          const { totals, days, groups } = summarize(
            kept.map((row) => ({
              row,
              task: {
                merged: row.merged !== 0,
                reviewRounds: row.reviewRounds,
                fixRounds: Math.max(row.implementerSessions - 1, 0),
                needsHuman: row.needsHuman,
                questions: row.questions,
                workSeconds:
                  row.workingStartedAt === null ? null : seconds(row.workingStartedAt, row.endedAt),
                inputTokens: row.inputTokens,
                outputTokens: row.outputTokens,
                cacheReadTokens: row.cacheReadTokens,
                cacheWriteTokens: row.cacheWriteTokens,
                costUsd: row.costUsd,
              },
            })),
            {
              day: ({ row }) => dayOfTime(row.endedAt),
              group: ({ row }) =>
                groupOf(query.group, qualityFields, {
                  harness: row.harness ?? "",
                  model: row.model ?? "",
                  effort: row.effort ?? "",
                  repository: row.repository,
                }),
              values: (set) => qualityValues(set.map(({ task }) => task)),
            },
          );
          return {
            totals,
            days,
            groups,
            options: {
              harnesses: distinct(nonEmpty(rows.map((row) => row.harness ?? ""))),
              models: distinct(nonEmpty(rows.map((row) => row.model ?? ""))),
              efforts: distinct(nonEmpty(rows.map((row) => row.effort ?? ""))),
              repositories: distinct(nonEmpty(rows.map((row) => row.repository))),
            },
          };
        },
        Effect.catchTag(["SqlError", "SchemaError"], databaseError),
      );

      return Usage.of({ usage, times, skills, quality });
    }),
  );
}
