import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./GitHubErrors.ts";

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
  HttpApiEndpoint.post("addedSubIssues", "/internal/tree-check/added-sub-issues", {
    payload: Schema.Struct({
      repository: Schema.String,
      workstream: Schema.Int,
      from: Schema.String,
      parent: Schema.Int,
    }),
    success: Schema.Struct({ subIssues: Schema.Array(AddedSubIssue) }),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
  HttpApiEndpoint.post("appAddedIssues", "/internal/tree-check/app-added", {
    payload: Schema.Struct({
      repository: Schema.String,
      workstream: Schema.Int,
      issues: Schema.Array(AddedByAppIssue),
    }),
    success: Schema.Struct({ added: Schema.Array(RepositoryNumber) }),
    error: [DatabaseError, GitHubError, UnknownRepository],
  }),
) {}
