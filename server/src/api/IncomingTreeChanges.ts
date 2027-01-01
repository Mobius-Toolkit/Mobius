import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { TreeIssueOf } from "../IncomingTreeChanges.ts";
import { DatabaseError } from "./DatabaseError.ts";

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
