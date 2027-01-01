import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { BlockersApplied, BlockersChange, TreeIssueOf } from "../IncomingTreeChanges.ts";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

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
  ) {}
