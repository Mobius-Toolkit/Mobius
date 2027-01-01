import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { StartChange, TriageChange } from "./api/IncomingChanges.ts";
import { GitHub, isGone, issueEvents } from "./GitHub.ts";
import type { GitHubError, Repository, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { fieldOf } from "./IncomingEvents.ts";
import { IssueStarts } from "./IssueStarts.ts";
import { IssueTriage } from "./IssueTriage.ts";
import { Trust } from "./Trust.ts";

const labeledChange = "labeled";
const startField = "start";
const triageField = "triage";

const StartMetadata = Schema.fromJsonString(
  Schema.Struct({ upgrade: Schema.optional(Schema.Boolean) }),
);
const TriageMetadata = Schema.fromJsonString(Schema.Struct({ at: Schema.optional(Schema.String) }));

const Found = Schema.Struct({ found: Schema.Int });
const Id = Schema.Struct({ id: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

type IncomingChangesError = DatabaseError | GitHubError | UnknownRepository | GoSocketError;

export class IncomingChanges extends Context.Service<
  IncomingChanges,
  {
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

      return IncomingChanges.of({ applyStart, applyTriage });
    }),
  );
}
