import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { WorkstreamRefused } from "./api/WorkstreamClose.ts";
import { WorkstreamConflict } from "./api/WorkstreamRoutes.ts";
import type {
  AutopilotLevel,
  ClosureItem,
  NextSetting,
  WaitingWorkstream,
  Workstream,
  WorkstreamDetails,
} from "./api/WorkstreamRoutes.ts";
import { GitHub, type GitHubError, type UnknownRepository } from "./GitHub.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import type { OwnerRecord } from "./IssueBindings.ts";
import { IssueBindings } from "./IssueBindings.ts";
import { Workstreams } from "./Workstreams.ts";
import { WorkstreamClose } from "./WorkstreamClose.ts";

const levelNames: Record<string, string> = {
  off: "Off",
  start: "Start tasks",
  merge: "Merge only",
  start_and_merge: "Start and merge",
};

const autopilotLevel = (autopilot: boolean, autoMerge: boolean): typeof AutopilotLevel.Type =>
  autopilot && autoMerge ? "start_and_merge" : autopilot ? "start" : autoMerge ? "merge" : "off";

const WorkstreamKey = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const conflict = (error: string) => new WorkstreamConflict({ error });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const refused = <A, R>(
  effect: Effect.Effect<
    A,
    DatabaseError | GoSocketError | GitHubError | UnknownRepository | WorkstreamRefused,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      GoSocketError: Effect.die,
      GitHubError: Effect.die,
      UnknownRepository: (error) =>
        Effect.fail(conflict(`The Mobius App has no access to ${error.fullName}.`)),
      WorkstreamRefused: (error) => Effect.fail(conflict(error.message)),
    }),
  );

const notOpen = "The issue is not an open Workstream.";

const leadRecord = (repository: string, number: number, text: string): OwnerRecord => ({
  text,
  chats: [{ organization: repository.split("/")[0] ?? "", repository, workstream: number }],
  links: [],
});

const workstreamRecord = (
  text: (name: string) => string,
  repository: string,
  number: number,
  title: string,
): OwnerRecord => {
  const name = `#${number} ${title}`.trim();
  return {
    text: text(name),
    chats: [{ organization: repository.split("/")[0] ?? "", repository, workstream: number }],
    links: [{ text: name, kind: "workstream", repository, number, name: "" }],
  };
};

export class WorkstreamRoutes extends Context.Service<
  WorkstreamRoutes,
  {
    // list gives the open Workstreams of the local copy by repository and the newest first, without the Workstreams whose
    // close runs. The copy can be one poll interval old.
    readonly list: Effect.Effect<ReadonlyArray<typeof Workstream.Type>, DatabaseError>;
    // waiting gives the open Workstreams that wait for the send of their create to GitHub, the newest first.
    readonly waiting: Effect.Effect<ReadonlyArray<typeof WaitingWorkstream.Type>, DatabaseError>;
    // details gives the creation time, the task counts, the settings and the MCP servers of an open Workstream. A task is
    // an issue in the sub-issue tree of the Workstream, at each depth. A Project, a bucket, a nested Workstream and the
    // issues below a nested Workstream are no tasks.
    readonly details: (
      repository: string,
      number: number,
    ) => Effect.Effect<typeof WorkstreamDetails.Type, WorkstreamConflict | DatabaseError>;
    // setAutopilot sets the Autopilot level of the open Workstream and acts at once.
    readonly setAutopilot: (
      repository: string,
      number: number,
      level: string,
    ) => Effect.Effect<OwnerRecord, WorkstreamConflict | DatabaseError>;
    // setEvergreen makes the open Workstream evergreen or not evergreen. It refuses the Maintenance Workstream and the
    // Skills Workstream, because Mobius manages them.
    readonly setEvergreen: (
      repository: string,
      number: number,
      on: boolean,
    ) => Effect.Effect<OwnerRecord, WorkstreamConflict | DatabaseError>;
    readonly complete: (
      repository: string,
      number: number,
    ) => Effect.Effect<OwnerRecord, WorkstreamConflict | DatabaseError>;
    readonly closure: (
      repository: string,
      number: number,
    ) => Effect.Effect<ReadonlyArray<typeof ClosureItem.Type>, WorkstreamConflict | DatabaseError>;
    readonly closeWontDo: (
      repository: string,
      number: number,
    ) => Effect.Effect<OwnerRecord, WorkstreamConflict | DatabaseError>;
  }
>()("mobius/server/WorkstreamRoutes") {
  static readonly layer = Layer.effect(
    WorkstreamRoutes,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const bindings = yield* IssueBindings;
      const workstreams = yield* Workstreams;
      const close = yield* WorkstreamClose;

      const listOpen = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          title: Schema.String,
          brief: Schema.String,
          autopilot: Schema.BooleanFromBit,
          autoMerge: Schema.BooleanFromBit,
          evergreen: Schema.BooleanFromBit,
          allTasksClosed: Schema.BooleanFromBit,
          reportedFinished: Schema.BooleanFromBit,
          readyToMerge: Schema.BooleanFromBit,
          openTodos: Schema.Int,
        }),
        execute: () => sql`
          SELECT w.repository, CAST(w.number AS INTEGER) AS number, w.title, w.body AS brief, w.autopilot,
                 w.auto_merge AS autoMerge, w.evergreen,
                 ((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL)
                  + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets'))
                  + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested'))) > 0
                 AND ((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL AND i.state != 'closed')
                      + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.state') != 'closed')
                      + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested') n WHERE json_extract(n.value, '$.state') != 'closed')) = 0 AS allTasksClosed,
                 w.finished_at IS NOT NULL
                 AND ((SELECT COUNT(*) FROM issues i WHERE i.workstream = w.id AND i.parent IS NULL AND json_extract(i.metadata, '$.github.bucket') IS NULL)
                      + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets'))
                      + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested'))) = 0 AS reportedFinished,
                 EXISTS (SELECT 1 FROM tasks t
                         WHERE t.workstream_repository = w.repository AND t.workstream = w.number AND t.state = 'ready_for_review') AS readyToMerge,
                 (SELECT COUNT(*) FROM inbox_items ii
                  WHERE ii.kind = 'todo' AND ii.workstream_repository = w.repository AND ii.workstream = w.number AND ii.dismissed_at IS NULL) AS openTodos
          FROM workstreams w
          WHERE w.state = 'open' AND w.number IS NOT NULL
          ORDER BY w.repository, w.number DESC`,
      });

      const listWaiting = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({
          id: Schema.Int,
          repository: Schema.String,
          title: Schema.String,
          evergreen: Schema.BooleanFromBit,
        }),
        execute: () => sql`
          SELECT id, repository, title, evergreen FROM workstreams
          WHERE state = 'open' AND number IS NULL
          ORDER BY id DESC`,
      });

      const getOpen = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({
          title: Schema.String,
          evergreen: Schema.BooleanFromBit,
          maintenance: Schema.BooleanFromBit,
          skills: Schema.BooleanFromBit,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          SELECT title, evergreen, maintenance, skills, created_at AS createdAt FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const listMcpServers = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          SELECT s.id FROM mcp_servers s
          JOIN workstream_mcp_servers w ON w.server = s.id
          WHERE w.repository = ${row.repository} AND w.workstream = ${row.number}
          ORDER BY s.name`,
      });

      const known = Effect.fn("WorkstreamRoutes.known")(function* (name: string) {
        return yield* github
          .repository(name)
          .pipe(
            Effect.catchTag("UnknownRepository", () =>
              Effect.fail(conflict(`The Mobius App has no access to ${name}.`)),
            ),
          );
      });

      const open = Effect.fn("WorkstreamRoutes.open")(function* (name: string, number: number) {
        const repository = yield* known(name);
        const [found] = yield* database(getOpen({ repository: repository.fullName, number }));
        if (found === undefined) {
          return yield* conflict(notOpen);
        }
        return { repository: repository.fullName, ...found };
      });

      const nextSetting = Effect.fn("WorkstreamRoutes.nextSetting")(function* (
        role: string,
        repository: string,
        number: number,
      ) {
        const { harness, model, effort, level } = yield* bindings
          .next(role, repository, number)
          .pipe(
            Effect.catchTag("IssueSettingRefused", (error) => Effect.fail(conflict(error.error))),
          );
        return {
          harness,
          model,
          effort,
          own: level === "workstream",
        } satisfies typeof NextSetting.Type;
      });

      const list = Effect.gen(function* () {
        const rows = yield* database(listOpen());
        const closing = yield* close.closing;
        return rows
          .filter(
            (row) =>
              !closing.some(
                (item) => item.repository === row.repository && item.number === row.number,
              ),
          )
          .map(({ autopilot, autoMerge, ...row }) => ({
            ...row,
            autopilot: autopilotLevel(autopilot, autoMerge),
          }));
      });

      const waiting = database(listWaiting());

      const details = Effect.fn("WorkstreamRoutes.details")(function* (
        name: string,
        number: number,
      ) {
        const found = yield* open(name, number);
        const repository = yield* known(name);
        const tasks = yield* close
          .copiedTasks(repository, number)
          .pipe(Effect.mapError((cause) => new DatabaseError({ cause })));
        const counted = tasks.filter((task) => !task.bucket && !task.project);
        const servers = yield* database(listMcpServers({ repository: found.repository, number }));
        return {
          createdAt: found.createdAt,
          completedTasks: counted.filter((task) => !task.open).length,
          openTasks: counted.filter((task) => task.open).length,
          evergreen: found.evergreen,
          maintenance: found.maintenance,
          skills: found.skills,
          lead: yield* nextSetting("lead", found.repository, number),
          operator: yield* nextSetting("operator", found.repository, number),
          implementer: yield* nextSetting("implementer", found.repository, number),
          mcpServers: servers.map((server) => server.id),
        };
      });

      const setAutopilot = Effect.fn("WorkstreamRoutes.setAutopilot")(function* (
        name: string,
        number: number,
        level: string,
      ) {
        const found = yield* open(name, number);
        yield* goSocket
          .setLevel(found.repository, number, found.title, level)
          .pipe(Effect.catchTag("GoSocketError", Effect.die));
        return leadRecord(
          found.repository,
          number,
          `You set the Autopilot level to ${levelNames[level]}.`,
        );
      });

      const setEvergreen = Effect.fn("WorkstreamRoutes.setEvergreen")(function* (
        name: string,
        number: number,
        on: boolean,
      ) {
        const found = yield* open(name, number);
        if (found.maintenance) {
          return yield* conflict(
            `#${number} is the Maintenance Workstream. Mobius manages it, so its evergreen value cannot change.`,
          );
        }
        if (found.skills) {
          return yield* conflict(
            `#${number} is the Skills Workstream. Mobius manages it, so its evergreen value cannot change.`,
          );
        }
        yield* workstreams
          .setEvergreen(found.repository, number, on)
          .pipe(Effect.catchTag("GoSocketError", Effect.die));
        return leadRecord(found.repository, number, `You turned Evergreen ${on ? "on" : "off"}.`);
      });

      const complete = Effect.fn("WorkstreamRoutes.complete")(function* (
        name: string,
        number: number,
      ) {
        const repository = yield* known(name);
        const title = yield* refused(close.complete(repository.fullName, number));
        return workstreamRecord(
          (text) => `You closed the Workstream ${text}.`,
          repository.fullName,
          number,
          title,
        );
      });

      const closeWontDo = Effect.fn("WorkstreamRoutes.closeWontDo")(function* (
        name: string,
        number: number,
      ) {
        const repository = yield* known(name);
        const title = yield* refused(close.closeWontDo(repository.fullName, number));
        return workstreamRecord(
          (text) => `You closed the Workstream ${text} as won't do.`,
          repository.fullName,
          number,
          title,
        );
      });

      const closure = Effect.fn("WorkstreamRoutes.closure")(function* (
        name: string,
        number: number,
      ) {
        const repository = yield* known(name);
        const items = yield* refused(close.closure(repository.fullName, number));
        return items.map((item): typeof ClosureItem.Type => ({
          kind: item.pullRequest ? "pullRequest" : "issue",
          repository: item.repository,
          number: item.number,
          title: item.title,
          url: item.url,
        }));
      });

      return WorkstreamRoutes.of({
        list,
        waiting,
        details,
        setAutopilot,
        setEvergreen,
        complete,
        closure,
        closeWontDo,
      });
    }),
  );
}
