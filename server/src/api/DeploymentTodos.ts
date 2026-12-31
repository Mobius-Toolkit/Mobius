import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

const Items = Schema.Struct({ items: Schema.Array(Schema.Int) });

export const BlockingRequest = Schema.Struct({ task: Schema.Int });

export const ReadyItemRequest = Schema.Struct({
  kind: Schema.String,
  dismissed: Schema.Boolean,
  repository: Schema.String,
  issue: Schema.Int,
  pullRequest: Schema.Int,
});

export const MarksRequest = Schema.Struct({
  task: Schema.Int,
  kind: Schema.String,
  name: Schema.String,
  mandatory: Schema.Int,
  afterMerge: Schema.Int,
});

export const OpenTodosRequest = Schema.Struct({
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
});

export class DeploymentTodosApiGroup extends HttpApiGroup.make("deploymentTodos").add(
  HttpApiEndpoint.post("blockingTodoItems", "/internal/deployment-todos/blocking", {
    payload: BlockingRequest,
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("blockingTodosOfItem", "/internal/deployment-todos/blocking-of-item", {
    payload: ReadyItemRequest,
    success: Items,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("todoMarks", "/internal/deployment-todos/marks", {
    payload: MarksRequest,
    success: Schema.Struct({
      mandatory: Schema.Boolean,
      afterMerge: Schema.Boolean,
      text: Schema.String,
    }),
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("openTodosSection", "/internal/deployment-todos/open-section", {
    payload: OpenTodosRequest,
    success: Schema.Struct({ section: Schema.String }),
    error: DatabaseError,
  }),
) {}
