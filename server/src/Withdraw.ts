import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GoNotices } from "./GoNotices.ts";
import type { GoSocketError } from "./GoSocket.ts";

const Item = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
});

const Action = Schema.Struct({
  id: Schema.Int,
  role: Schema.String,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

export const Caller = Schema.Struct({
  lead: Schema.Boolean,
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

// text is the answer of the tool. refused is the refusal text, or an empty text.
export const Withdrawn = Schema.Struct({ text: Schema.String, refused: Schema.String });

const refused = (text: string) => ({ text: "", refused: text });
const done = { text: "The request is withdrawn.", refused: "" };

export class Withdraw extends Context.Service<
  Withdraw,
  {
    // withdraw closes the open request id of the caller. The refusal for a request that does not exist is the same as
    // the refusal for the request of another agent.
    readonly withdraw: (
      caller: typeof Caller.Type,
      id: number,
    ) => Effect.Effect<typeof Withdrawn.Type, DatabaseError | GoSocketError>;
  }
>()("mobius/server/Withdraw") {
  static readonly layer = Layer.effect(
    Withdraw,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const go = yield* GoNotices;

      const findItem = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Schema.Struct({ ...Item.fields, dismissed: Schema.BooleanFromBit }),
        execute: (id) => sql`
          SELECT id, kind, organization, repository, workstream_repository AS workstreamRepository,
                 workstream, issue, dismissed_at IS NOT NULL AS dismissed
          FROM inbox_items WHERE id = ${id}`,
      });

      const findAction = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Action,
        execute: (item) => sql`
          SELECT id, role, organization, repository, workstream FROM pending_actions
          WHERE inbox_item = ${item}`,
      });

      const withdrawAction = Effect.fn("Withdraw.withdrawAction")(function* (
        caller: typeof Caller.Type,
        item: typeof Item.Type,
        notYours: typeof Withdrawn.Type,
      ) {
        const found = yield* findAction(item.id);
        if (found._tag === "None") {
          return notYours;
        }
        const action = found.value;
        if (
          action.role !== (caller.lead ? "lead" : "coordinator") ||
          action.organization !== caller.organization ||
          action.repository !== caller.repository ||
          action.workstream !== caller.workstream
        ) {
          return notYours;
        }
        if (!(yield* go.withdrawAction(action.id))) {
          return refused("The action runs now or the Owner decided it. Withdraw changes nothing.");
        }
        return done;
      });

      const withdraw = Effect.fn("Withdraw.withdraw")(function* (
        caller: typeof Caller.Type,
        id: number,
      ) {
        const notYours = refused(`You have no open request with the ID ${id}.`);
        const found = yield* findItem(id);
        if (found._tag === "None" || found.value.dismissed) {
          return notYours;
        }
        const item = found.value;
        if (item.kind === "question" && item.issue !== 0 && caller.lead) {
          if (
            item.workstreamRepository !== caller.repository ||
            item.workstream !== caller.workstream
          ) {
            return notYours;
          }
          return refused("Close a question on GitHub with close_question.");
        }
        if (
          item.kind === "question" &&
          item.repository === "" &&
          item.issue === 0 &&
          !caller.lead &&
          item.organization === caller.organization
        ) {
          yield* go.withdrawQuestion(item.id);
          return done;
        }
        if (item.kind === "approval") {
          return yield* withdrawAction(caller, item, notYours);
        }
        return notYours;
      });

      return Withdraw.of({
        withdraw: (caller, id) =>
          withdraw(caller, id).pipe(
            Effect.catchTags({
              SqlError: (cause) => Effect.fail(new DatabaseError({ cause })),
              SchemaError: (cause) => Effect.fail(new DatabaseError({ cause })),
            }),
          ),
      });
    }),
  );
}
