import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });

export const AddedSubIssue = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  actor: Schema.String,
  createdAt: Schema.String,
  byApp: Schema.Boolean,
});

export const AddedByAppIssue = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  author: Schema.String,
  parentRepository: Schema.String,
  parentNumber: Schema.Int,
  bucket: Schema.Int,
});

export class TreeCheckApiGroup extends HttpApiGroup.make("treeCheck").add(
  HttpApiEndpoint.post("check", "/internal/tree-check/check", {
    payload: Schema.Struct({
      repository: Schema.String,
      forceWalk: Schema.Array(RepositoryNumber),
    }),
    success: Schema.Struct({ touched: Schema.Array(Schema.String) }),
  }),
) {}
