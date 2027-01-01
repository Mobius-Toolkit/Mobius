import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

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

export const BlockersChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  metadata: Schema.String,
});

export const BlockersApplied = Schema.Struct({});

export const ParentChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

export const ParentApplied = Schema.Struct({
  added: Schema.Boolean,
});

export const TreeIssueChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

export const TreeIssueApplied = Schema.Struct({ inTree: Schema.Boolean });

export class IncomingTreeChangesApiGroup extends HttpApiGroup.make("incomingTreeChanges")
  .add(
    HttpApiEndpoint.post("treeIssueOf", "/internal/tree/issue", {
      payload: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
      success: TreeIssueOf,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("subtreeIDs", "/internal/tree/subtree", {
      payload: Schema.Struct({ root: Schema.Int }),
      success: Schema.Struct({ ids: Schema.Array(Schema.Int) }),
      error: DatabaseError,
    }),
  ) {}
