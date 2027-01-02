import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { FieldChange, StartChange, TriageChange } from "./api/IncomingChanges.ts";
import { GitHub, isGone, issue, issueEvents } from "./GitHub.ts";
import type { GitHubError, Repository, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";
import type { WorkstreamOp } from "./GoSocket.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { fieldOf } from "./IncomingEvents.ts";
import { IncomingTreeChanges } from "./IncomingTreeChanges.ts";
import { IssueStarts } from "./IssueStarts.ts";
import { IssueTriage } from "./IssueTriage.ts";
import { Trust } from "./Trust.ts";
import { Workstreams } from "./Workstreams.ts";

const labeledChange = "labeled";
const unlabeledChange = "unlabeled";
const closedChange = "closed";
const reopenedChange = "reopened";
const stateField = "state";
const workstreamField = "workstream";
const titleField = "title";
const bodyField = "body";
const autopilotField = "autopilot";
const autoMergeField = "auto_merge";
const evergreenField = "evergreen";
const closedCompleted = "completed";
const closedNotPlanned = "not planned";
const startField = "start";
const triageField = "triage";
const stateLabelsField = "state_labels";
const parentField = "parent";
const blockersField = "blockers";
const kindField = "kind";
const maintenanceField = "maintenance";
const skillsField = "skills";
const settingFields = new Set([
  autopilotField,
  autoMergeField,
  evergreenField,
  maintenanceField,
  skillsField,
]);

const StartMetadata = Schema.fromJsonString(
  Schema.Struct({ upgrade: Schema.optional(Schema.Boolean) }),
);
const TriageMetadata = Schema.fromJsonString(Schema.Struct({ at: Schema.optional(Schema.String) }));

const TitleBodyMetadata = Schema.fromJsonString(
  Schema.Struct({ title: Schema.optional(Schema.String), body: Schema.optional(Schema.String) }),
);

const PendingRow = Schema.Struct({
  id: Schema.Int,
  externalId: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

const Found = Schema.Struct({ found: Schema.Int });
const Id = Schema.Struct({ id: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

// mayChange tells if the actor of the change may change the row.
const mayChange = (
  from: Repository,
  target: Repository,
  change: typeof FieldChange.Type,
  trusted: boolean,
) =>
  trusted ||
  (change.field === stateField &&
    [from, target].some(
      (found) => change.actor.toLowerCase() === `${found.appSlug}[bot]`.toLowerCase(),
    ));

type IncomingChangesError = DatabaseError | GitHubError | UnknownRepository | GoSocketError;

export class IncomingChanges extends Context.Service<
  IncomingChanges,
  {
    // applyPending applies each pending incoming change of the repository target in the order of the rows, and marks it
    // done. A change that fails stays pending, and holds the later changes until the next poll. repository is the
    // polled repository: the changes use it when the App cannot read target. It gives the issues that a parent change
    // put in a Workstream tree, with their repository in lower case.
    readonly applyPending: (
      repository: string,
      target: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly repository: string; readonly number: number }>,
      IncomingChangesError
    >;
    // applyStart requests a Start for an add of mobius:ready by a trusted user, and adds and sends an outgoing change
    // that removes mobius:ready. An upgrade change also accepts the Mobius App, because an open mobius:ready from before
    // the upgrade can have the App as its actor. A removal of mobius:ready changes nothing. person tells if the actor is
    // a trusted user. It gives true when a trusted person started the issue, so Go adds the Record.
    readonly applyStart: (
      repository: string,
      change: typeof StartChange.Type,
      person: boolean,
    ) => Effect.Effect<boolean, IncomingChangesError>;
    // applyTriage sets the triage state from the incoming change of the label mobius:triage, when its actor is a
    // trusted user. For another actor, it adds and sends an outgoing change, so the send writes the state of issues
    // back. It changes nothing when the Mobius App wrote the label later, because the row already has that state. The
    // poll can read the event after the copy of the tree gave the row its state from the label, or after accept_issue
    // changed the state.
    readonly applyTriage: (
      repository: string,
      change: typeof TriageChange.Type,
      trusted: boolean,
    ) => Effect.Effect<void, IncomingChangesError>;
    // applyWorkstream applies the incoming change of the label of a Workstream, or of its title, body, state. An actor
    // that may change the row is a trusted user, or the App for the state: a close or a reopen by the App that reaches
    // this point matches no own write, so an agent of Mobius made it. For another actor, it adds and sends an outgoing
    // change of the field, so the send writes the value of workstreams back. An add of the label of a Workstream that
    // has a row, and a removal of the label of an issue with no row, change nothing.
    readonly applyWorkstream: (
      repository: string,
      change: typeof FieldChange.Type,
      trusted: boolean,
    ) => Effect.Effect<void, IncomingChangesError>;
    // applySetting applies the incoming change of a setting label of a Workstream, when its actor is a trusted user.
    // For another actor, and for an evergreen change of a Workstream that Mobius manages, it adds and sends an outgoing
    // change of the field, so the send writes the label of the row back. A Workstream with no copy has no setting to
    // change.
    readonly applySetting: (
      repository: string,
      change: typeof FieldChange.Type,
      trusted: boolean,
    ) => Effect.Effect<void, IncomingChangesError>;
    // applyReopen reopens the Workstream of a reopened issue with no row, when the actor may change the row.
    readonly applyReopen: (
      repository: string,
      change: typeof FieldChange.Type,
      trusted: boolean,
    ) => Effect.Effect<void, IncomingChangesError>;
  }
>()("mobius/server/IncomingChanges") {
  static readonly layer = Layer.effect(
    IncomingChanges,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const trust = yield* Trust;
      const starts = yield* IssueStarts;
      const triage = yield* IssueTriage;
      const trees = yield* IncomingTreeChanges;
      const workstreams = yield* Workstreams;

      const addFieldChange = SqlSchema.findOne({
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

      const listPending = SqlSchema.findAll({
        Request: Schema.String,
        Result: PendingRow,
        execute: (target) => sql`
          SELECT id, external_id AS externalId, repository, number, field, change, actor, metadata
          FROM incoming_changes WHERE repository = ${target} AND status = 'pending' ORDER BY id`,
      });

      const setDone = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`UPDATE incoming_changes SET status = 'done' WHERE id = ${id}`,
      });

      const hasLaterTriageChangeOfActor = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          actor: Schema.String,
          after: Schema.Int,
        }),
        Result: Found,
        // The external id of a triage change is the id of its event, and a later event has a higher id.
        execute: (row) => sql`
          SELECT 1 AS found FROM incoming_changes
          WHERE integration = 'github' AND repository = ${row.repository} AND number = ${row.number}
            AND field = ${triageField} AND actor = ${row.actor} COLLATE NOCASE
            AND CAST(external_id AS INTEGER) > ${row.after}`,
      });

      const hasPendingTriageChange = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Found,
        execute: (row) => sql`
          SELECT 1 AS found FROM outgoing_changes
          WHERE repository = ${row.repository} AND number = ${row.number} AND field = ${triageField}
            AND status = 'pending'`,
      });

      const hasWorkstream = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Found,
        execute: (row) => sql`
          SELECT 1 AS found FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const findOpenWorkstream = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({
          title: Schema.String,
          autopilot: Schema.Int,
          autoMerge: Schema.Int,
          maintenance: Schema.Int,
          skills: Schema.Int,
        }),
        execute: (row) => sql`
          SELECT title, autopilot, auto_merge AS autoMerge, maintenance, skills FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      // changeRepository gives the repository with the name, or from when the App cannot read it.
      const changeRepository = Effect.fn("IncomingChanges.changeRepository")(function* (
        name: string,
        from: Repository,
      ) {
        if (name.toLowerCase() === from.fullName.toLowerCase()) {
          return from;
        }
        return yield* github
          .repository(name)
          .pipe(Effect.catchTag("UnknownRepository", () => Effect.succeed(from)));
      });

      const writeBack = Effect.fn("IncomingChanges.writeBack")(function* (
        target: Repository,
        change: { readonly repository: string; readonly number: number },
        field: string,
      ) {
        const created = yield* database(
          addFieldChange({
            repository: change.repository,
            number: change.number,
            field,
            at: DateTime.formatIso(yield* DateTime.now),
          }),
        );
        yield* goSocket.sendOutgoing(target.fullName, created.id);
      });

      const applyStart = Effect.fn("IncomingChanges.applyStart")(function* (
        repository: string,
        change: typeof StartChange.Type,
        person: boolean,
      ) {
        if (change.change !== labeledChange) {
          return false;
        }
        const target = yield* changeRepository(
          change.repository,
          yield* github.repository(repository),
        );
        const meta = yield* database(Schema.decodeEffect(StartMetadata)(change.metadata));
        const trusted =
          meta.upgrade === true ? trust.trustedAuthor(target.appSlug, change.actor) : person;
        const started = trusted
          ? yield* starts.requestStart(target.fullName, change.number, change.actor)
          : false;
        yield* writeBack(target, change, startField);
        return person && started;
      });

      const triageWrittenLater = Effect.fn("IncomingChanges.triageWrittenLater")(function* (
        target: Repository,
        change: typeof TriageChange.Type,
      ) {
        const app = `${target.appSlug}[bot]`;
        const later = yield* database(
          hasLaterTriageChangeOfActor({
            repository: change.repository,
            number: change.number,
            actor: app,
            after: change.id,
          }),
        );
        if (later.length > 0) {
          return true;
        }
        const pending = yield* database(
          hasPendingTriageChange({ repository: change.repository, number: change.number }),
        );
        if (pending.length > 0) {
          return true;
        }
        const events = yield* issueEvents(target, change.number).pipe(
          Effect.catchTag("GitHubError", (error) =>
            isGone(error.cause) ? Effect.succeed([]) : Effect.fail(error),
          ),
        );
        return events.some(
          (event) =>
            event.id > change.id &&
            event.actor?.login.toLowerCase() === app.toLowerCase() &&
            Option.exists(
              fieldOf({
                id: event.id,
                event: event.event,
                actor: event.actor.login,
                label: "label" in event ? (event.label?.name ?? "") : "",
                renamedTo: "rename" in event ? event.rename.to : "",
                createdAt: event.created_at,
              }),
              (found) => found.field === triageField,
            ),
        );
      });

      const applyTriage = Effect.fn("IncomingChanges.applyTriage")(function* (
        repository: string,
        change: typeof TriageChange.Type,
        trusted: boolean,
      ) {
        const target = yield* changeRepository(
          change.repository,
          yield* github.repository(repository),
        );
        if (!trusted) {
          return yield* writeBack(target, change, triageField);
        }
        if (yield* triageWrittenLater(target, change)) {
          return;
        }
        const labeled = change.change === labeledChange;
        const at = labeled
          ? Option.fromNullishOr(
              (yield* database(Schema.decodeEffect(TriageMetadata)(change.metadata))).at,
            ).pipe(
              Option.filter((text) => text !== ""),
              Option.map(DateTime.makeUnsafe),
            )
          : Option.none();
        yield* triage.setTriage(target.fullName, change.number, labeled, at);
      });

      const operation = (
        repository: string,
        change: typeof FieldChange.Type,
        op: typeof WorkstreamOp.Type.op,
        input: Partial<typeof WorkstreamOp.Type> = {},
      ) =>
        goSocket.workstreamChange({
          repository,
          op,
          number: change.number,
          level: "",
          reason: "",
          ...input,
        });

      const reopen = Effect.fn("IncomingChanges.reopen")(function* (
        repository: string,
        change: typeof FieldChange.Type,
      ) {
        yield* workstreams.reopen(repository, change.number, change.actor);
      });

      const applyWorkstream = Effect.fn("IncomingChanges.applyWorkstream")(function* (
        repository: string,
        change: typeof FieldChange.Type,
        trusted: boolean,
      ) {
        const from = yield* github.repository(repository);
        const target = yield* changeRepository(change.repository, from);
        const stored =
          (yield* database(hasWorkstream({ repository: change.repository, number: change.number })))
            .length > 0;
        const allowed = mayChange(from, target, change, trusted);
        if (change.field === workstreamField) {
          if (change.change === labeledChange && !stored) {
            return allowed
              ? yield* workstreams.add(repository, change.number, change.actor)
              : yield* writeBack(from, change, change.field);
          }
          if (change.change === unlabeledChange && stored) {
            return allowed
              ? yield* workstreams.remove(repository, change.number)
              : yield* writeBack(from, change, change.field);
          }
          return;
        }
        if (change.change === reopenedChange && allowed) {
          return yield* reopen(repository, change);
        }
        if (change.change === closedChange && allowed) {
          const found = yield* issue(from, change.number);
          const reason = Option.exists(
            found,
            (value) => value.state_reason === "not_planned" || value.state_reason === "duplicate",
          )
            ? closedNotPlanned
            : closedCompleted;
          return yield* operation(repository, change, "close", { reason });
        }
        if (!stored) {
          return;
        }
        if (!allowed) {
          return yield* writeBack(from, change, change.field);
        }
        const meta = yield* database(Schema.decodeEffect(TitleBodyMetadata)(change.metadata));
        if (change.field === titleField) {
          yield* workstreams.setTitle(repository, change.number, meta.title ?? "");
        } else if (change.field === bodyField) {
          yield* workstreams.changeBrief(repository, change.number, change.actor, meta.body ?? "");
        }
      });

      const applyReopen = Effect.fn("IncomingChanges.applyReopen")(function* (
        repository: string,
        change: typeof FieldChange.Type,
        trusted: boolean,
      ) {
        const from = yield* github.repository(repository);
        const target = yield* changeRepository(change.repository, from);
        if (change.field === stateField && change.change === reopenedChange) {
          if (mayChange(from, target, change, trusted)) {
            yield* reopen(repository, change);
          }
        }
      });

      const applySetting = Effect.fn("IncomingChanges.applySetting")(function* (
        repository: string,
        change: typeof FieldChange.Type,
        trusted: boolean,
      ) {
        const from = yield* github.repository(repository);
        const copied = yield* database(
          findOpenWorkstream({ repository: change.repository, number: change.number }),
        );
        if (Option.isNone(copied)) {
          if (change.field === evergreenField) {
            const applied = yield* trees.applyTreeIssue(repository, change, trusted);
            if (applied.inTree) {
              return;
            }
          }
          yield* Effect.logInfo("The Workstream has no copy").pipe(
            Effect.annotateLogs({
              field: change.field,
              repository: change.repository,
              number: change.number,
            }),
          );
          return;
        }
        const on = change.change === labeledChange;
        if (!trusted) {
          return yield* writeBack(from, change, change.field);
        }
        if (change.field === autopilotField || change.field === autoMergeField) {
          const autopilot = change.field === autopilotField ? on : copied.value.autopilot !== 0;
          const autoMerge = change.field === autoMergeField ? on : copied.value.autoMerge !== 0;
          const level =
            autopilot && autoMerge
              ? "start_and_merge"
              : autopilot
                ? "start"
                : autoMerge
                  ? "merge"
                  : "off";
          yield* workstreams.changeLevel(
            repository,
            change.number,
            copied.value.title,
            level,
            `@${change.actor}`,
          );
          return yield* operation(repository, change, "apply-level", { level });
        }
        if (
          change.field === evergreenField &&
          (copied.value.maintenance !== 0 || copied.value.skills !== 0)
        ) {
          return yield* writeBack(from, change, change.field);
        }
        if (change.field === evergreenField) {
          yield* workstreams.setEvergreen(repository, change.number, on);
        } else if (change.field === maintenanceField) {
          yield* workstreams.setMaintenance(repository, change.number, on);
        } else if (change.field === skillsField) {
          yield* workstreams.setSkills(repository, change.number, on);
        }
      });

      const applyChange = Effect.fn("IncomingChanges.applyChange")(function* (
        from: Repository,
        row: typeof PendingRow.Type,
      ) {
        const repository = from.fullName;
        const trusted = trust.trustedUser(row.actor);
        const change = {
          repository: row.repository,
          number: row.number,
          field: row.field,
          change: row.change,
          actor: row.actor,
          metadata: row.metadata,
        };
        if (row.field === stateLabelsField) {
          yield* goSocket.applyStateLabels(repository, change);
          return false;
        }
        if (row.field === parentField) {
          return (yield* trees.applyParent(repository, change, trusted)).added;
        }
        if (row.field === blockersField) {
          yield* trees.applyBlockers(repository, change, trusted);
          return false;
        }
        if (row.field === kindField) {
          yield* trees.applyTreeIssue(repository, change, trusted);
          return false;
        }
        if (row.field === triageField) {
          const id = yield* database(Schema.decodeEffect(Schema.FiniteFromString)(row.externalId));
          yield* applyTriage(repository, { ...change, id }, trusted);
          return false;
        }
        if (row.field === startField) {
          if (yield* applyStart(repository, change, trusted)) {
            yield* goSocket.addStartedRecord(repository, change);
          }
          return false;
        }
        if (settingFields.has(row.field)) {
          yield* applySetting(repository, change, trusted);
          return false;
        }
        if (row.field !== workstreamField) {
          const stored =
            (yield* database(hasWorkstream({ repository: row.repository, number: row.number })))
              .length > 0;
          if (!stored) {
            const applied = yield* trees.applyTreeIssue(repository, change, trusted);
            if (!applied.inTree && row.field === stateField && row.change === reopenedChange) {
              yield* applyReopen(repository, change, trusted);
            }
            return false;
          }
        }
        yield* applyWorkstream(repository, change, trusted);
        return false;
      });

      const applyPending = Effect.fn("IncomingChanges.applyPending")(function* (
        repository: string,
        target: string,
      ) {
        const from = yield* changeRepository(target, yield* github.repository(repository));
        const rows = yield* database(listPending(target));
        const entered: Array<{ readonly repository: string; readonly number: number }> = [];
        for (const row of rows) {
          if (yield* applyChange(from, row)) {
            entered.push({ repository: row.repository.toLowerCase(), number: row.number });
          }
          yield* database(setDone(row.id));
        }
        return entered;
      });

      return IncomingChanges.of({
        applyPending,
        applyStart,
        applyTriage,
        applyWorkstream,
        applySetting,
        applyReopen,
      });
    }),
  );
}
