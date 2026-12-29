import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { IssueSettingConflict, IssueSettingRefused } from "./api/IssueSettings.ts";
import type { IssueSetting } from "./api/IssueSettings.ts";
import { GoIssueBindings } from "./GoIssueBindings.ts";
import type { BindingSpec, SessionBinding } from "./GoIssueBindings.ts";
import { type ChatRecord, GoSocket, GoSocketError } from "./GoSocket.ts";
import { Slots } from "./Slots.ts";

export type Setting = typeof IssueSetting.Type;
export type OwnerRecord = typeof ChatRecord.Type;

const bindingRoles = ["implementer", "lead", "operator"];

const refuse = (text: string) => new IssueSettingRefused({ error: text });

const noSetting = (role: string) => refuse(`The Role ${role} has no setting for an issue.`);

const eventRef = (workstreamRepository: string, repository: string, number: number) =>
  repository === workstreamRepository ? `#${number}` : `${repository}#${number}`;

const taskName = (
  workstreamRepository: string,
  repository: string,
  number: number,
  title: string,
) => `${eventRef(workstreamRepository, repository, number)} ${title}`.trim();

const bindingText = (setting: Setting) =>
  `${setting.harness} · ${setting.model}${setting.effort === "" ? "" : ` · ${setting.effort}`}`;

const organizationOf = (repository: string) => repository.split("/")[0] ?? "";

const taskRecord = (
  text: string,
  chat: { readonly organization: string; readonly repository: string; readonly workstream: number },
  link: { readonly name: string; readonly repository: string; readonly number: number },
): OwnerRecord => ({
  text,
  chats: [chat],
  links: [
    {
      text: link.name,
      kind: "task",
      repository: link.repository,
      number: link.number,
      name: "",
    },
  ],
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const TreeRow = Schema.Struct({ repository: Schema.String, workstream: Schema.Int });
const TargetRequest = Schema.Struct({ repository: Schema.String, number: Schema.Int });
const BindingRequest = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  role: Schema.String,
});
const StoredBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

export class IssueBindings extends Context.Service<
  IssueBindings,
  {
    // next gives the binding that the next session of role gets for the task issue or the Workstream issue, and its
    // level.
    readonly next: (
      role: string,
      repository: string,
      issue: number,
    ) => Effect.Effect<
      typeof SessionBinding.Type,
      IssueSettingRefused | DatabaseError | GoSocketError
    >;
    // set sets the Harness, the model and the effort of role for the task issue or the Workstream issue. It refuses a
    // setting that the Roles page would refuse. The next session uses the setting, and a session that runs keeps its
    // binding.
    readonly set: (
      role: string,
      repository: string,
      issue: number,
      setting: Setting,
    ) => Effect.Effect<void, IssueSettingRefused | DatabaseError | GoSocketError>;
    // clear removes the setting of role for the task issue or the Workstream issue.
    readonly clear: (
      role: string,
      repository: string,
      issue: number,
    ) => Effect.Effect<void, IssueSettingRefused | DatabaseError | GoSocketError>;
    // checkOpenWorkstream refuses an issue that is not an open Workstream.
    readonly checkOpenWorkstream: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, IssueSettingConflict | DatabaseError | GoSocketError>;
    // setSetting sets the setting for the Owner. It shows the change on the Workstream page and gives the Record.
    readonly setSetting: (
      role: string,
      repository: string,
      issue: number,
      setting: Setting,
    ) => Effect.Effect<OwnerRecord, IssueSettingRefused | DatabaseError | GoSocketError>;
    // clearSetting clears the setting for the Owner. When the issue has no setting, it changes nothing and its Record
    // has no chat.
    readonly clearSetting: (
      role: string,
      repository: string,
      issue: number,
    ) => Effect.Effect<OwnerRecord, IssueSettingRefused | DatabaseError | GoSocketError>;
  }
>()("mobius/server/IssueBindings") {
  static readonly layer = Layer.effect(
    IssueBindings,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const go = yield* GoIssueBindings;
      const goSocket = yield* GoSocket;
      const slots = yield* Slots;

      const findWorkstream = SqlSchema.findOneOption({
        Request: TargetRequest,
        Result: Schema.Struct({ found: Schema.Int }),
        execute: ({ repository, number }) => sql`
          SELECT 1 AS found FROM workstreams
          WHERE repository = ${repository} COLLATE NOCASE AND number = ${number} AND state = 'open'`,
      });

      const findOpenWorkstream = SqlSchema.findOneOption({
        Request: TargetRequest,
        Result: Schema.Struct({ found: Schema.Int }),
        execute: ({ repository, number }) => sql`
          SELECT 1 AS found FROM workstreams
          WHERE repository = ${repository} AND number = ${number} AND state = 'open'`,
      });

      const findTree = SqlSchema.findOneOption({
        Request: TargetRequest,
        Result: TreeRow,
        execute: ({ repository, number }) => sql`
          SELECT w.repository AS repository, w.number AS workstream FROM issues i
          JOIN workstreams w ON w.id = i.workstream
          WHERE i.number = ${number} AND i.repository = ${repository}
          ORDER BY w.repository, w.number
          LIMIT 1`,
      });

      const findTitle = SqlSchema.findOneOption({
        Request: TargetRequest,
        Result: Schema.Struct({ title: Schema.String }),
        execute: ({ repository, number }) =>
          sql`SELECT title FROM issues WHERE repository = ${repository} AND number = ${number}`,
      });

      const findBinding = SqlSchema.findOneOption({
        Request: BindingRequest,
        Result: StoredBinding,
        execute: ({ repository, issue, role }) => sql`
          SELECT harness, model, effort FROM issue_bindings
          WHERE repository = ${repository} AND issue = ${issue} AND role = ${role}`,
      });

      const upsert = SqlSchema.void({
        Request: Schema.Struct({
          ...BindingRequest.fields,
          ...StoredBinding.fields,
          updatedAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
          VALUES (${row.repository}, ${row.issue}, ${row.role}, ${row.harness}, ${row.model}, ${row.effort},
                  ${row.updatedAt})
          ON CONFLICT (repository, issue, role) DO UPDATE SET harness = excluded.harness, model = excluded.model,
            effort = excluded.effort, updated_at = excluded.updated_at`,
      });

      const remove = SqlSchema.void({
        Request: BindingRequest,
        execute: ({ repository, issue, role }) =>
          sql`DELETE FROM issue_bindings WHERE repository = ${repository} AND issue = ${issue} AND role = ${role}`,
      });

      // specOf gives the spec of the session of role that decides the binding for the issue of repository. The issue is
      // a Workstream issue or a task issue in the local copy.
      const specOf = Effect.fn("IssueBindings.specOf")(function* (
        role: string,
        repository: string,
        issue: number,
      ) {
        if (!bindingRoles.includes(role)) {
          return yield* noSetting(role);
        }
        const target = { repository, number: issue };
        const workstream = yield* database(findWorkstream(target));
        if (Option.isSome(workstream)) {
          return {
            role,
            repository,
            workstreamRepository: repository,
            workstream: issue,
            issue: 0,
          } satisfies BindingSpec;
        }
        if (role !== "implementer") {
          return yield* refuse(`${repository}#${issue} is not a Workstream issue.`);
        }
        const tree = yield* database(findTree(target));
        if (Option.isNone(tree)) {
          return yield* refuse(`${repository}#${issue} is in no Workstream.`);
        }
        return {
          role,
          repository,
          workstreamRepository: tree.value.repository,
          workstream: tree.value.workstream,
          issue,
        } satisfies BindingSpec;
      });

      const next = Effect.fn("IssueBindings.next")(function* (
        role: string,
        repository: string,
        issue: number,
      ) {
        return yield* go.binding(yield* specOf(role, repository, issue));
      });

      const set = Effect.fn("IssueBindings.set")(function* (
        role: string,
        repository: string,
        issue: number,
        setting: Setting,
      ) {
        const spec = yield* specOf(role, repository, issue);
        const refused = yield* go.check(spec, setting);
        if (refused !== "") {
          return yield* refuse(refused);
        }
        const now = yield* DateTime.now;
        yield* database(
          upsert({ repository, issue, role, ...setting, updatedAt: DateTime.formatIso(now) }),
        );
        yield* goSocket.publishPauses;
        yield* slots.wake;
      });

      const clear = Effect.fn("IssueBindings.clear")(function* (
        role: string,
        repository: string,
        issue: number,
      ) {
        if (!bindingRoles.includes(role)) {
          return yield* noSetting(role);
        }
        yield* database(remove({ repository, issue, role }));
        yield* goSocket.publishPauses;
        yield* slots.wake;
      });

      const knownRepository = Effect.fn("IssueBindings.knownRepository")(function* (
        repository: string,
      ) {
        if (!(yield* go.knowsRepository(repository))) {
          return yield* refuse(`The Mobius App has no access to ${repository}.`);
        }
      });

      const checkOpenWorkstream = Effect.fn("IssueBindings.checkOpenWorkstream")(function* (
        repository: string,
        number: number,
      ) {
        if (!(yield* go.knowsRepository(repository))) {
          return yield* new IssueSettingConflict({
            error: `The Mobius App has no access to ${repository}.`,
          });
        }
        const open = yield* database(findOpenWorkstream({ repository, number }));
        if (Option.isNone(open)) {
          return yield* new IssueSettingConflict({ error: "The issue is not an open Workstream." });
        }
      });

      // settingRecord gives the Record for the Lead chat of the Workstream of the issue, in the form "The Owner <action>
      // the <session>". The session is the Lead, the Operator, the Implementer of the Workstream or the Implementer of a
      // task. A task that is in no Workstream has no Lead chat, so its Record is for the Coordinator chat of the
      // organization.
      const settingRecord = Effect.fn("IssueBindings.settingRecord")(function* (
        role: string,
        repository: string,
        issue: number,
        action: (subject: string) => string,
      ) {
        const target = { repository, number: issue };
        const organization = organizationOf(repository);
        if (Option.isSome(yield* database(findWorkstream(target)))) {
          const subject =
            role === "lead"
              ? "Lead"
              : role === "operator"
                ? "Operator"
                : "Implementer of the Workstream";
          return {
            text: action(subject),
            chats: [{ organization, repository, workstream: issue }],
            links: [],
          } satisfies OwnerRecord;
        }
        const tree = yield* database(findTree(target));
        const title = yield* database(findTitle(target)).pipe(
          Effect.map((found) => (Option.isSome(found) ? found.value.title : "")),
          Effect.catchTag("DatabaseError", (error) =>
            Effect.logWarning("Mobius cannot read the title of an issue for a record.").pipe(
              Effect.annotateLogs({ repository, issue, error: String(error.cause) }),
              Effect.as(""),
            ),
          ),
        );
        if (Option.isNone(tree)) {
          const name = taskName("", repository, issue, title);
          return taskRecord(
            action(`Implementer of ${name}`),
            { organization, repository: "", workstream: 0 },
            { name, repository, number: issue },
          );
        }
        const name = taskName(tree.value.repository, repository, issue, title);
        return taskRecord(
          action(`Implementer of ${name}`),
          {
            organization: organizationOf(tree.value.repository),
            repository: tree.value.repository,
            workstream: tree.value.workstream,
          },
          { name, repository, number: issue },
        );
      });

      const setSetting = Effect.fn("IssueBindings.setSetting")(function* (
        role: string,
        repository: string,
        issue: number,
        setting: Setting,
      ) {
        yield* knownRepository(repository);
        yield* set(role, repository, issue, setting);
        yield* goSocket.publishWorkstreams;
        return yield* settingRecord(
          role,
          repository,
          issue,
          (subject) => `The Owner set the ${subject} to ${bindingText(setting)}.`,
        );
      });

      const clearSetting = Effect.fn("IssueBindings.clearSetting")(function* (
        role: string,
        repository: string,
        issue: number,
      ) {
        yield* knownRepository(repository);
        const found = yield* database(findBinding({ repository, issue, role }));
        if (Option.isNone(found)) {
          return { text: "", chats: [], links: [] } satisfies OwnerRecord;
        }
        yield* clear(role, repository, issue);
        yield* goSocket.publishWorkstreams;
        return yield* settingRecord(
          role,
          repository,
          issue,
          (subject) => `The Owner cleared the setting of the ${subject}.`,
        );
      });

      return IssueBindings.of({
        next,
        set,
        clear,
        checkOpenWorkstream,
        setSetting,
        clearSetting,
      });
    }),
  );
}
