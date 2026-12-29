import { Array as Arr, Context, DateTime, Effect, Layer, Option, Order, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { SkillRoleCount, SkillUsageRequest } from "./api/SkillUsage.ts";
import { SkillUsageAnswer } from "./api/SkillUsage.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";

// The name of a Role in the config is its id, but for the Lead.
const configName = (role: string): string => (role === "lead_chat" ? "lead" : role);

const Bounds = Schema.Struct({ after: Schema.String, before: Schema.String });

const SkillRow = Schema.Struct({
  session: Schema.Int,
  organization: Schema.String,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  skill: Schema.String,
  source: Schema.String,
  used: Schema.Int,
  at: Schema.String,
});

const OldSkillUse = Schema.Struct({
  id: Schema.Int,
  session: Schema.Int,
  organization: Schema.String,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  skill: Schema.String,
  usedAt: Schema.String,
});

interface Sum {
  readonly skill: string;
  readonly harness: string;
  readonly role: string;
  readonly had: Set<number>;
  readonly used: Set<number>;
  uses: number;
  lastUse: number;
}

const keyOrder = Order.combine(
  Order.mapInput(Order.String, (sum: Sum) => sum.skill),
  Order.combine(
    Order.mapInput(Order.String, (sum: Sum) => sum.harness),
    Order.mapInput(Order.String, (sum: Sum) => sum.role),
  ),
);

const second = (millis: number): string =>
  `${DateTime.formatIso(DateTime.makeUnsafe(millis)).slice(0, 19)}Z`;

const lastUse = (sum: Sum): string => (sum.uses === 0 ? "none" : second(sum.lastUse));

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const millisOf = (text: string): number =>
  Option.match(DateTime.make(text), { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis });

export class SkillUsage extends Context.Service<
  SkillUsage,
  {
    // usage gives the skills of the skill repository of the organization with their usage from the start of the period,
    // and before its end.
    readonly usage: (
      request: typeof SkillUsageRequest.Type,
    ) => Effect.Effect<typeof SkillUsageAnswer.Type, DatabaseError | GoSocketError>;
    // moveOld moves the rows of old_skill_uses into skill_uses. A use has the source mobius when the skill repository of
    // its organization had a skill with that name in a commit. The rows of an organization whose names Mobius cannot read
    // stay for the next call.
    readonly moveOld: Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/SkillUsage") {
  static readonly layer = Layer.effect(
    SkillUsage,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const go = yield* GoSocket;

      const listRows = SqlSchema.findAll({
        Request: Bounds,
        Result: SkillRow,
        execute: ({ after, before }) => sql`
          SELECT session, organization, repository, role, harness, skill, source, 1 AS used, used_at AS at
          FROM skill_uses
          WHERE used_at >= ${after} AND used_at < ${before}
          UNION ALL
          SELECT session, organization, repository, role, harness, skill, 'mobius' AS source, 0 AS used, copied_at AS at
          FROM session_skills
          WHERE copied_at >= ${after} AND copied_at < ${before}`,
      });

      const listOld = SqlSchema.findAll({
        Request: Schema.Void,
        Result: OldSkillUse,
        execute: () => sql`
          SELECT id, session, organization, repository, role, harness, skill, used_at AS usedAt
          FROM old_skill_uses ORDER BY id`,
      });

      const addUse = SqlSchema.void({
        Request: OldSkillUse.mapFields((fields) => ({ ...fields, source: Schema.String })),
        execute: (row) => sql`
          INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at)
          VALUES (${row.session}, ${row.organization}, ${row.repository}, ${row.role}, ${row.harness}, ${row.skill},
                  ${row.source}, ${row.usedAt})`,
      });

      const deleteOld = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM old_skill_uses WHERE id = ${id}`,
      });

      const usage = Effect.fn("SkillUsage.usage")(function* (
        request: typeof SkillUsageRequest.Type,
      ) {
        const from = millisOf(request.from);
        const to = millisOf(request.to);
        const repository = yield* go.skillRepository(request.organization);
        if (!repository.found) {
          return { found: false, text: "", folders: [], roles: [] };
        }
        const rows = yield* database(
          listRows({ after: second(from - 1000), before: second(to + 1000) }),
        );
        const folders = repository.folders.map((skill) => skill.folder);
        const copied = new Map<string, Sum>();
        const harness = new Map<string, Sum>();
        for (const row of rows) {
          const at = millisOf(row.at);
          if (row.organization !== request.organization || at < from || at >= to) {
            continue;
          }
          const fromHarness = row.source === "harness";
          const sums = fromHarness ? harness : copied;
          let skill = row.skill;
          if (!fromHarness) {
            const own = `repos/${row.repository.slice(row.repository.indexOf("/") + 1)}/${row.skill}`;
            if (folders.includes(own)) {
              skill = own;
            }
          }
          const role = configName(row.role);
          const key = JSON.stringify([skill, row.harness, role]);
          let sum = sums.get(key);
          if (sum === undefined) {
            sum = {
              skill,
              harness: row.harness,
              role,
              had: new Set(),
              used: new Set(),
              uses: 0,
              lastUse: 0,
            };
            sums.set(key, sum);
          }
          if (row.used === 0) {
            sum.had.add(row.session);
          } else {
            sum.used.add(row.session);
            sum.uses += 1;
            sum.lastUse = Math.max(sum.lastUse, at);
          }
        }
        const sorted = (sums: Map<string, Sum>, keep: (sum: Sum) => boolean) =>
          Arr.sort([...sums.values()].filter(keep), keyOrder);

        let text = `Skill usage from ${second(from)} to ${second(to)} (UTC).\n`;
        if (request.unrecorded.length > 0) {
          text += `Mobius records no skill use for: ${request.unrecorded.join(", ")}.\n`;
        }
        for (const skill of repository.folders) {
          const name = skill.folder.slice(skill.folder.lastIndexOf("/") + 1);
          const description = skill.description.split(/\s+/).filter(Boolean).join(" ");
          text += `\n## ${name}\n\nFolder: ${skill.folder}/\nDescription: ${description}\nRoles: ${skill.roles}\n\n`;
          const keys = sorted(copied, (sum) => sum.skill === skill.folder);
          if (keys.length === 0) {
            text += "No copy and no use\n";
            continue;
          }
          text += "| Harness | Role | Had | Used | Uses | Last use |\n|---|---|---|---|---|---|\n";
          for (const sum of keys) {
            text += `| ${sum.harness} | ${sum.role} | ${sum.had.size} | ${sum.used.size} | ${sum.uses} | ${lastUse(sum)} |\n`;
          }
        }
        text += "\n## Skills of the source harness\n\n";
        const outside = sorted(harness, () => true);
        if (outside.length === 0) {
          text += "No use\n";
        } else {
          text +=
            "| Skill | Harness | Role | Used | Uses | Last use |\n|---|---|---|---|---|---|\n";
          for (const sum of outside) {
            text += `| ${sum.skill} | ${sum.harness} | ${sum.role} | ${sum.used.size} | ${sum.uses} | ${lastUse(sum)} |\n`;
          }
        }
        const counts = (sums: Map<string, Sum>, source: typeof SkillRoleCount.Type.source) =>
          [...sums.values()].map((sum) => ({
            skill: sum.skill,
            harness: sum.harness,
            role: sum.role,
            source,
            had: sum.had.size,
            used: sum.used.size,
          }));
        return {
          found: true,
          text,
          folders: repository.folders.map((skill) => ({
            folder: skill.folder,
            problems: skill.problems,
          })),
          roles: [...counts(copied, "copied"), ...counts(harness, "harness")],
        };
      });

      const moveOld = Effect.gen(function* () {
        const rows = yield* database(listOld());
        const names = new Map<string, ReadonlyArray<string>>();
        const failed = new Set<string>();
        for (const row of rows) {
          if (failed.has(row.organization)) {
            continue;
          }
          let known = names.get(row.organization);
          if (known === undefined) {
            const read = yield* go.skillNamesEver(row.organization).pipe(Effect.option);
            if (Option.isNone(read)) {
              yield* Effect.logWarning(
                "The skill names for the old skill uses are unreadable",
              ).pipe(Effect.annotateLogs({ organization: row.organization }));
              failed.add(row.organization);
              continue;
            }
            known = read.value;
            names.set(row.organization, known);
          }
          yield* sql
            .withTransaction(
              addUse({ ...row, source: known.includes(row.skill) ? "mobius" : "harness" }).pipe(
                Effect.andThen(deleteOld(row.id)),
              ),
            )
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("The old skill use did not move").pipe(
                  Effect.annotateLogs({ id: String(row.id), error: String(cause) }),
                ),
              ),
            );
        }
      });

      return SkillUsage.of({ usage, moveOld });
    }),
  );
}
