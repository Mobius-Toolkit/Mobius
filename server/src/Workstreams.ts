import { Config, Context, DateTime, Effect, Layer, Option, Predicate, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { CopyState } from "./CopyState.ts";
import { CopyTree, type WorkstreamIssue } from "./CopyTree.ts";
import {
  GitHub,
  issue,
  parentIssue,
  type GitHubError,
  type Repository,
  type UnknownRepository,
} from "./GitHub.ts";
import { GoSession } from "./GoSession.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { RecurringDirectories } from "./RecurringDirectories.ts";

const titleField = "title";
const bodyField = "body";
const autopilotField = "autopilot";
const autoMergeField = "auto_merge";
const evergreenField = "evergreen";
const maintenanceField = "maintenance";
const skillsField = "skills";
const workstreamLabel = "mobius:workstream";

const levelNames: Record<string, string> = {
  off: "Off",
  start: "Start tasks",
  merge: "Merge only",
  start_and_merge: "Start and merge",
};

const startsTasks = (level: string) => level === "start" || level === "start_and_merge";

const mergesPullRequests = (level: string) => level === "merge" || level === "start_and_merge";

const autopilotLevel = (autopilot: boolean, autoMerge: boolean) =>
  autopilot && autoMerge ? "start_and_merge" : autopilot ? "start" : autoMerge ? "merge" : "off";

const Id = Schema.Struct({ id: Schema.Int });

const Settings = Schema.Struct({
  autopilot: Schema.BooleanFromBit,
  autoMerge: Schema.BooleanFromBit,
  evergreen: Schema.BooleanFromBit,
});

const WorkstreamKey = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const quote = (text: string) =>
  text === ""
    ? ""
    : text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");

const timeText = (at: DateTime.DateTime) => {
  const iso = DateTime.formatIso(at);
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

type WorkstreamsError = DatabaseError | GoSocketError;

type AddError = WorkstreamsError | GitHubError | UnknownRepository;

export class Workstreams extends Context.Service<
  Workstreams,
  {
    // setBrief writes brief with no Lead chat link line into the open Workstream row and adds an outgoing body change in
    // the same transaction, then sends it. It gives the id of the outgoing change, or 0 when the Workstream is not open.
    readonly setBrief: (
      repository: string,
      number: number,
      brief: string,
    ) => Effect.Effect<number, WorkstreamsError>;
    // changeBrief is setBrief for the change of the Brief by actor on GitHub. When the Workstream is open, it also adds
    // a brief_change event for the Lead.
    readonly changeBrief: (
      repository: string,
      number: number,
      actor: string,
      brief: string,
    ) => Effect.Effect<void, WorkstreamsError>;
    // setTitle writes title into the Workstream row and adds an outgoing title change in the same transaction, then
    // sends it.
    readonly setTitle: (
      repository: string,
      number: number,
      title: string,
    ) => Effect.Effect<void, WorkstreamsError>;
    // setLevel sets the Autopilot level in workstreams, adds the outgoing changes that write mobius:autopilot and
    // mobius:auto-merge in the same transaction, and sends them. found is false when the Workstream has no row.
    // changed tells if the level differs from the old level.
    readonly setLevel: (
      repository: string,
      number: number,
      level: string,
    ) => Effect.Effect<{ readonly found: boolean; readonly changed: boolean }, WorkstreamsError>;
    // changeLevel sets the level and publishes the change. A level that differs from the old level also adds an event
    // for the Lead. title is the title of the Workstream. actor names who changed the level. The caller acts on the
    // live tasks.
    readonly changeLevel: (
      repository: string,
      number: number,
      title: string,
      level: string,
      actor: string,
    ) => Effect.Effect<void, WorkstreamsError>;
    // setEvergreen sets the evergreen setting, adds the outgoing change that writes mobius:evergreen in the same
    // transaction, sends it and publishes the change.
    readonly setEvergreen: (
      repository: string,
      number: number,
      on: boolean,
    ) => Effect.Effect<void, WorkstreamsError>;
    // setMaintenance sets the maintenance setting, adds the outgoing change that writes mobius:maintenance in the same
    // transaction, sends it and publishes the change. A Maintenance Workstream is evergreen, so a value on with
    // evergreen off also sets evergreen on and adds its outgoing change.
    readonly setMaintenance: (
      repository: string,
      number: number,
      on: boolean,
    ) => Effect.Effect<void, WorkstreamsError>;
    // setSkills sets the skills setting, adds the outgoing change that writes mobius:skills in the same transaction,
    // sends it and publishes the change.
    readonly setSkills: (
      repository: string,
      number: number,
      on: boolean,
    ) => Effect.Effect<void, WorkstreamsError>;
    // add adds the row of the open Workstream issue when it has none, and copies its tree when the copy of the
    // repository is complete. It adds a creation event for the Lead when it added the row or when none exists. An issue
    // with no label mobius:workstream is no Workstream, so the subtree of the issue goes to the Workstream above it.
    readonly add: (
      repository: string,
      number: number,
      actor: string,
    ) => Effect.Effect<void, AddError>;
    // reopen reopens the Workstream of the issue when its row is closed, adds its outgoing state change, copies its tree
    // when the copy of the repository is complete, and adds a reopen event for the Lead.
    readonly reopen: (
      repository: string,
      number: number,
      actor: string,
    ) => Effect.Effect<void, AddError>;
    // remove deletes the row of the Workstream with its tree and owned data, copies the subtree into the Workstream
    // above it, and stops its live work.
    readonly remove: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, DatabaseError | GoSocketError>;
    // recopyAfterRemoval copies the subtree rooted at the issue into the Workstream above it, because the issue is no
    // Workstream, so it is a task of that Workstream. Existing rows of other issues stay unchanged.
    readonly recopyAfterRemoval: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, AddError>;
  }
>()("mobius/server/Workstreams") {
  static readonly layer = Layer.effect(
    Workstreams,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const goSession = yield* GoSession;
      const recurringDirectories = yield* RecurringDirectories;
      const github = yield* GitHub;
      const copyTree = yield* CopyTree;
      const copyState = yield* CopyState;
      const uiURL = yield* Config.String("MOBIUS_UI_URL").pipe(Config.withDefault(""));

      const addChange = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.field}, 'pending', ${row.at})
          RETURNING id`,
      });

      const writeBody = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          body: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          UPDATE workstreams SET body = ${row.body}
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'
          RETURNING id`,
      });

      const writeTitle = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          title: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          UPDATE workstreams SET title = ${row.title}
          WHERE repository = ${row.repository} AND number = ${row.number}
          RETURNING id`,
      });

      const getWorkstream = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Schema.Struct({ title: Schema.String, body: Schema.String }),
        execute: (row) => sql`
          SELECT title, body FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const getSettings = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Settings,
        execute: (row) => sql`
          SELECT autopilot, auto_merge AS autoMerge, evergreen FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const writeLevel = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          autopilot: Schema.Boolean,
          autoMerge: Schema.Boolean,
        }),
        execute: (row) => sql`
          UPDATE workstreams SET autopilot = ${row.autopilot ? 1 : 0}, auto_merge = ${row.autoMerge ? 1 : 0}
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const writeSetting = Effect.fn("Workstreams.writeSetting")(function* (
        column: "evergreen" | "maintenance" | "skills",
        repository: string,
        number: number,
        on: boolean,
      ) {
        yield* sql`UPDATE workstreams SET ${sql(column)} = ${on ? 1 : 0}
          WHERE repository = ${repository} AND number = ${number}`;
      });

      const findOpenWorkstream = SqlSchema.findAll({
        Request: WorkstreamKey,
        Result: Id,
        execute: (row) => sql`
          SELECT id FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const hasEvent = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          kind: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          SELECT id FROM lead_events
          WHERE repository = ${row.repository} AND workstream = ${row.number} AND kind = ${row.kind}
          LIMIT 1`,
      });

      const withoutChatLink = (repository: string, number: number, body: string) => {
        const link = `[Open the Lead chat in Mobius](${uiURL}/workstreams/${repository}/${number})`;
        const kept =
          uiURL === ""
            ? body
            : body
                .split("\n")
                .filter((line) => line.trim() !== link)
                .join("\n");
        return kept.replace(/[ \t\r\n]+$/, "");
      };

      const addFieldChange = Effect.fn("Workstreams.addFieldChange")(function* (
        repository: string,
        number: number,
        field: string,
      ) {
        const created = yield* addChange({
          repository,
          number,
          field,
          at: DateTime.formatIso(yield* DateTime.now),
        });
        return created.id;
      });

      const sendAll = Effect.fn("Workstreams.sendAll")(function* (
        repository: string,
        ids: ReadonlyArray<number>,
      ) {
        for (const id of ids) {
          yield* goSocket.sendOutgoing(repository, id);
        }
      });

      const leadEvent = Effect.fn("Workstreams.leadEvent")(function* (
        repository: string,
        number: number,
        title: string,
        kind: string,
        text: string,
      ) {
        const name = `#${number} "${title}"`;
        yield* goSession.leadEvent({
          workstreamRepository: repository,
          workstream: number,
          repository: "",
          issue: 0,
          kind,
          text,
          links: [{ text: name, kind: "workstream", repository, number, name: "" }],
        });
      });

      const setBrief = Effect.fn("Workstreams.setBrief")(function* (
        repository: string,
        number: number,
        brief: string,
      ) {
        const id = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const updated = yield* writeBody({
                repository,
                number,
                body: withoutChatLink(repository, number, brief),
              });
              return updated.length === 0
                ? 0
                : yield* addFieldChange(repository, number, bodyField);
            }),
          ),
        );
        if (id === 0) {
          return 0;
        }
        yield* goSocket.publishWorkstreams;
        yield* goSocket.sendOutgoing(repository, id);
        return id;
      });

      const changeBrief = Effect.fn("Workstreams.changeBrief")(function* (
        repository: string,
        number: number,
        actor: string,
        brief: string,
      ) {
        if ((yield* setBrief(repository, number, brief)) === 0) {
          return;
        }
        const [row] = yield* database(getWorkstream({ repository, number }));
        if (row === undefined) {
          return;
        }
        const at = timeText(yield* DateTime.now);
        yield* leadEvent(
          repository,
          number,
          row.title,
          "brief_change",
          `${at} change of the Brief of Workstream #${number} "${row.title}" by @${actor}:\n\n${quote(row.body)}`,
        );
      });

      const setTitle = Effect.fn("Workstreams.setTitle")(function* (
        repository: string,
        number: number,
        title: string,
      ) {
        const id = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const updated = yield* writeTitle({ repository, number, title });
              return updated.length === 0
                ? 0
                : yield* addFieldChange(repository, number, titleField);
            }),
          ),
        );
        if (id === 0) {
          return;
        }
        yield* goSocket.publishWorkstreams;
        yield* goSocket.sendOutgoing(repository, id);
      });

      const setLevel = Effect.fn("Workstreams.setLevel")(function* (
        repository: string,
        number: number,
        level: string,
      ) {
        const done = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const [before] = yield* getSettings({ repository, number });
              if (before === undefined) {
                return undefined;
              }
              yield* writeLevel({
                repository,
                number,
                autopilot: startsTasks(level),
                autoMerge: mergesPullRequests(level),
              });
              const ids = [
                yield* addFieldChange(repository, number, autopilotField),
                yield* addFieldChange(repository, number, autoMergeField),
              ];
              return {
                ids,
                changed: autopilotLevel(before.autopilot, before.autoMerge) !== level,
              };
            }),
          ),
        );
        if (done === undefined) {
          return { found: false, changed: false };
        }
        yield* sendAll(repository, done.ids);
        return { found: true, changed: done.changed };
      });

      const changeLevel = Effect.fn("Workstreams.changeLevel")(function* (
        repository: string,
        number: number,
        title: string,
        level: string,
        actor: string,
      ) {
        const { found, changed } = yield* setLevel(repository, number, level);
        if (!found) {
          return;
        }
        yield* goSocket.publishWorkstreams;
        if (!changed) {
          return;
        }
        const at = timeText(yield* DateTime.now);
        yield* leadEvent(
          repository,
          number,
          title,
          "autopilot",
          `${at} Autopilot of Workstream #${number} "${title}" is "${levelNames[level]}", by ${actor}.`,
        );
      });

      const setEvergreen = Effect.fn("Workstreams.setEvergreen")(function* (
        repository: string,
        number: number,
        on: boolean,
      ) {
        const id = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* writeSetting("evergreen", repository, number, on);
              return yield* addFieldChange(repository, number, evergreenField);
            }),
          ),
        );
        yield* sendAll(repository, [id]);
        yield* goSocket.publishWorkstreams;
      });

      const setMaintenance = Effect.fn("Workstreams.setMaintenance")(function* (
        repository: string,
        number: number,
        on: boolean,
      ) {
        const ids = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* writeSetting("maintenance", repository, number, on);
              const found = [yield* addFieldChange(repository, number, maintenanceField)];
              const [settings] = yield* getSettings({ repository, number });
              if (!on || settings === undefined || settings.evergreen) {
                return found;
              }
              yield* writeSetting("evergreen", repository, number, true);
              return [...found, yield* addFieldChange(repository, number, evergreenField)];
            }),
          ),
        );
        yield* sendAll(repository, ids);
        yield* goSocket.publishWorkstreams;
      });

      const setSkills = Effect.fn("Workstreams.setSkills")(function* (
        repository: string,
        number: number,
        on: boolean,
      ) {
        const id = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* writeSetting("skills", repository, number, on);
              return yield* addFieldChange(repository, number, skillsField);
            }),
          ),
        );
        yield* sendAll(repository, [id]);
        yield* goSocket.publishWorkstreams;
      });

      const readIssue = Effect.fn("Workstreams.readIssue")(function* (
        repository: string,
        number: number,
      ) {
        const found = yield* issue(yield* github.repository(repository), number);
        return Option.flatMap(found, (data) => {
          const labels = data.labels.map((label) =>
            Predicate.isString(label) ? label : (label.name ?? ""),
          );
          return labels.includes(workstreamLabel)
            ? Option.some({
                open: data.state === "open",
                issue: {
                  number,
                  title: data.title,
                  body: data.body ?? "",
                  createdAt: data.created_at,
                  labels,
                } satisfies typeof WorkstreamIssue.Type,
              })
            : Option.none();
        });
      });

      const workstreamEvent = Effect.fn("Workstreams.workstreamEvent")(function* (
        kind: string,
        what: string,
        repository: string,
        found: typeof WorkstreamIssue.Type,
        actor: string,
      ) {
        const at = timeText(yield* DateTime.now);
        yield* leadEvent(
          repository,
          found.number,
          found.title,
          kind,
          `${at} ${what} #${found.number} "${found.title}" by @${actor}:\n\n${quote(found.body)}`,
        );
      });

      // workstreamOf gives the nearest Workstream above the issue number, or none.
      const workstreamOf = Effect.fn("Workstreams.workstreamOf")(function* (
        repository: string,
        number: number,
      ) {
        let current: Repository = yield* github.repository(repository);
        let child = number;
        for (;;) {
          const found = yield* parentIssue(current, child);
          if (Option.isNone(found)) {
            return Option.none<{ readonly repository: string; readonly number: number }>();
          }
          const parent = found.value;
          const url = parent.repository_url ?? "";
          if (!url.toLowerCase().endsWith(`/repos/${current.fullName.toLowerCase()}`)) {
            const name = url.slice(url.indexOf("/repos/") + "/repos/".length);
            const other = yield* github.repository(name).pipe(
              Effect.map(Option.some),
              Effect.catchTag("UnknownRepository", () => Effect.succeed(Option.none())),
            );
            if (Option.isNone(other)) {
              return Option.none<{ readonly repository: string; readonly number: number }>();
            }
            current = other.value;
          }
          const labels = parent.labels.map((label) =>
            Predicate.isString(label) ? label : (label.name ?? ""),
          );
          if (labels.includes(workstreamLabel)) {
            return Option.some({ repository: current.fullName, number: parent.number });
          }
          child = parent.number;
        }
      });

      const recopyAfterRemoval = Effect.fn("Workstreams.recopyAfterRemoval")(function* (
        repository: string,
        number: number,
      ) {
        const above = yield* workstreamOf(repository, number);
        if (Option.isNone(above)) {
          return;
        }
        const stored = yield* database(
          findOpenWorkstream({ repository: above.value.repository, number: above.value.number }),
        );
        if (stored.length > 0) {
          yield* copyTree.copySubtree(
            above.value.repository,
            above.value.number,
            repository,
            number,
          );
        }
        yield* goSocket.publishWorkstreams;
      });

      const add = Effect.fn("Workstreams.add")(function* (
        repository: string,
        number: number,
        actor: string,
      ) {
        const found = yield* readIssue(repository, number);
        if (Option.isNone(found)) {
          return yield* recopyAfterRemoval(repository, number);
        }
        if (!found.value.open) {
          return;
        }
        const copy = yield* copyState.isCopied(repository);
        const answer = yield* copyTree.add(repository, found.value.issue, copy);
        if (answer.copyFailed) {
          yield* copyState.breakCopy(repository);
        }
        if (answer.added || (copy && !answer.copyFailed)) {
          yield* goSocket.publishWorkstreams;
        }
        const created =
          answer.added ||
          (yield* database(hasEvent({ repository, number, kind: "creation" }))).length === 0;
        if (created) {
          yield* workstreamEvent(
            "creation",
            "creation of Workstream",
            repository,
            found.value.issue,
            actor,
          );
        }
      });

      const reopen = Effect.fn("Workstreams.reopen")(function* (
        repository: string,
        number: number,
        actor: string,
      ) {
        const found = yield* readIssue(repository, number);
        if (Option.isNone(found)) {
          return;
        }
        const copy = yield* copyState.isCopied(repository);
        const answer = yield* copyTree.reopen(repository, found.value.issue, copy);
        if (answer.copyFailed) {
          yield* copyState.breakCopy(repository);
        }
        if (!answer.reopened) {
          return;
        }
        yield* goSocket.publishWorkstreams;
        yield* goSocket.sendOutgoing(repository, answer.changeId);
        yield* workstreamEvent(
          "reopen",
          "reopen of Workstream",
          repository,
          found.value.issue,
          actor,
        );
      });

      const remove = Effect.fn("Workstreams.remove")(function* (
        repository: string,
        number: number,
      ) {
        const answer = yield* copyTree.remove(repository, number);
        if (answer.deleted) {
          yield* recurringDirectories.remove(answer.recurring);
          yield* goSocket.publishWorkstreams;
          yield* recopyAfterRemoval(repository, number).pipe(
            Effect.catch((error) =>
              Effect.logWarning("copy the trees after the removal of the Workstream", error),
            ),
          );
        }
        yield* goSocket.stopWorkstream(repository, number);
      });

      return Workstreams.of({
        add,
        reopen,
        remove,
        recopyAfterRemoval,
        setBrief,
        changeBrief,
        setTitle,
        setLevel,
        changeLevel,
        setEvergreen,
        setMaintenance,
        setSkills,
      });
    }),
  );
}
