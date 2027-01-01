import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

export const TreeIssue = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  number: Schema.NullOr(Schema.Int),
  body: Schema.String,
  state: Schema.String,
  workstream: Schema.NullOr(Schema.Int),
  kind: Schema.String,
  metadata: Schema.String,
  workstreamRepository: Schema.NullOr(Schema.String),
  workstreamNumber: Schema.NullOr(Schema.Int),
});

export const TreeIssueOf = Schema.Struct({
  issue: Schema.NullOr(TreeIssue),
  inTree: Schema.Boolean,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class IncomingTreeChanges extends Context.Service<
  IncomingTreeChanges,
  {
    // treeIssueOf gives the row of the issue, and tells if the issue is in a Workstream tree.
    readonly treeIssueOf: (
      repository: string,
      number: number,
    ) => Effect.Effect<typeof TreeIssueOf.Type, DatabaseError>;
    // subtreeIDs gives the id of the issue root and the ids of all its descendants in the order of a breadth-first
    // walk over `parent`.
    readonly subtreeIDs: (rootID: number) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
  }
>()("mobius/server/IncomingTreeChanges") {
  static readonly layer = Layer.effect(
    IncomingTreeChanges,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const findTreeIssue = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: TreeIssue,
        execute: (row) => sql`
          SELECT i.id, i.repository, i.number, i.body, i.state, i.workstream, i.kind, i.metadata,
                 w.repository AS workstreamRepository, w.number AS workstreamNumber
          FROM issues i
          LEFT JOIN workstreams w ON w.id = i.workstream
          WHERE i.repository = ${row.repository} AND i.number = ${row.number}`,
      });

      const childIDs = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (parent) => sql`SELECT id FROM issues WHERE parent = ${parent}`,
      });

      const treeIssueOf = Effect.fn("IncomingTreeChanges.treeIssueOf")(function* (
        repository: string,
        number: number,
      ) {
        const found = yield* database(findTreeIssue({ repository, number }));
        if (Option.isNone(found)) {
          return { issue: null, inTree: false };
        }
        const issue = found.value;
        return {
          issue,
          inTree:
            issue.workstream !== null &&
            issue.workstreamRepository !== null &&
            issue.workstreamNumber !== null,
        };
      });

      const subtreeIDs = Effect.fn("IncomingTreeChanges.subtreeIDs")(function* (rootID: number) {
        const order = [rootID];
        const seen = new Set(order);
        for (let i = 0; i < order.length; i++) {
          const children = yield* database(childIDs(order[i]));
          for (const child of children) {
            if (!seen.has(child.id)) {
              seen.add(child.id);
              order.push(child.id);
            }
          }
        }
        return order;
      });

      return IncomingTreeChanges.of({ treeIssueOf, subtreeIDs });
    }),
  );
}
