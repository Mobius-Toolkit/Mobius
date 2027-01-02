import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const RecurringTaskView = Schema.Struct({
  id: Schema.Int,
  cron: Schema.String,
  text: Schema.String,
  project: Schema.Int,
  projectTitle: Schema.String,
  paused: Schema.Boolean,
  next: Schema.NullOr(Schema.String),
  runs: Schema.Array(
    Schema.Struct({ time: Schema.String, result: Schema.String, reason: Schema.String }),
  ),
});

export const RecurringFailure = Schema.Literals([
  "",
  "no_task",
  "pending",
  "no_workstream",
  "empty_text",
  "cron",
]);

const Link = Schema.Struct({
  text: Schema.String,
  kind: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  name: Schema.String,
});

// The line of an Owner action for the Lead chat of the Workstream.
export const RecurringRecord = Schema.Struct({
  repository: Schema.String,
  workstream: Schema.Int,
  text: Schema.String,
  links: Schema.Array(Link),
});

const Workstream = Schema.Struct({ repository: Schema.String, workstream: Schema.Int });
const Task = Schema.Struct({ ...Workstream.fields, id: Schema.Int });
const Fields = Schema.Struct({
  cron: Schema.String,
  text: Schema.String,
  project: Schema.Int,
});

// A failure names its kind. message is the reason of a wrong cron expression.
const Failed = { failure: RecurringFailure, message: Schema.String };

export class RecurringApiGroup extends HttpApiGroup.make("recurring").add(
  HttpApiEndpoint.post("list", "/internal/recurring/list", {
    payload: Workstream,
    success: Schema.Struct({ ...Failed, tasks: Schema.Array(RecurringTaskView) }),
  }),
  HttpApiEndpoint.post("add", "/internal/recurring/add", {
    payload: Schema.Struct({ ...Workstream.fields, ...Fields.fields }),
    success: Schema.Struct({ ...Failed, task: Schema.NullOr(RecurringTaskView) }),
  }),
  HttpApiEndpoint.post("update", "/internal/recurring/update", {
    payload: Schema.Struct({ ...Task.fields, ...Fields.fields }),
    success: Schema.Struct({ ...Failed, task: Schema.NullOr(RecurringTaskView) }),
  }),
  HttpApiEndpoint.post("remove", "/internal/recurring/remove", {
    payload: Task,
    success: Schema.Struct(Failed),
  }),
  HttpApiEndpoint.post("ownerSetPaused", "/internal/recurring/owner-set-paused", {
    payload: Schema.Struct({ ...Task.fields, paused: Schema.Boolean }),
    success: Schema.Struct({
      ...Failed,
      task: Schema.NullOr(RecurringTaskView),
      record: Schema.NullOr(RecurringRecord),
    }),
  }),
  HttpApiEndpoint.post("ownerRemove", "/internal/recurring/owner-remove", {
    payload: Task,
    success: Schema.Struct({ ...Failed, record: Schema.NullOr(RecurringRecord) }),
  }),
  HttpApiEndpoint.post("ownerRun", "/internal/recurring/owner-run", {
    payload: Task,
    success: Schema.Struct({
      ...Failed,
      task: Schema.NullOr(RecurringTaskView),
      record: Schema.NullOr(RecurringRecord),
    }),
  }),
  HttpApiEndpoint.post("nextTimes", "/internal/recurring/next-times", {
    payload: Schema.Struct({ expression: Schema.String, n: Schema.Int }),
    success: Schema.Struct({ ...Failed, times: Schema.Array(Schema.String) }),
  }),
  HttpApiEndpoint.post("check", "/internal/recurring/check", {
    payload: Schema.Struct({ cron: Schema.String, text: Schema.String }),
    success: Schema.Struct(Failed),
  }),
  HttpApiEndpoint.post("directory", "/internal/recurring/directory", {
    payload: Schema.Struct({ id: Schema.Int }),
    success: Schema.Struct({ text: Schema.String }),
  }),
  HttpApiEndpoint.post("run", "/internal/recurring/run", {
    success: Schema.Struct({}),
  }),
) {}
