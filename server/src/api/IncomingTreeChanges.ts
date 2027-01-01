import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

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

export const BlockersApplied = Schema.Struct({ writeBack: Schema.NullOr(Schema.Int) });

export const ParentChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
});

export const ParentApplied = Schema.Struct({
  added: Schema.Boolean,
  treeWriteBack: Schema.NullOr(Schema.Int),
  detachedWriteBack: Schema.Boolean,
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
  )
  .add(
    HttpApiEndpoint.post("applyBlockers", "/internal/incoming/apply-blockers", {
      payload: Schema.Struct({
        repository: Schema.String,
        change: BlockersChange,
        trusted: Schema.Boolean,
      }),
      success: BlockersApplied,
      error: [DatabaseError, GitHubError, UnknownRepository],
    }),
  )
  .add(
    HttpApiEndpoint.post("applyParent", "/internal/incoming/apply-parent", {
      payload: Schema.Struct({
        repository: Schema.String,
        change: ParentChange,
        trusted: Schema.Boolean,
      }),
      success: ParentApplied,
      error: [DatabaseError, GitHubError, UnknownRepository],
    }),
  )
  .add(
    HttpApiEndpoint.post("applyTreeIssue", "/internal/incoming/apply-tree-issue", {
      payload: Schema.Struct({
        repository: Schema.String,
        change: TreeIssueChange,
        trusted: Schema.Boolean,
      }),
      success: TreeIssueApplied,
      error: [DatabaseError, GitHubError, UnknownRepository],
    }),
  ) {}
