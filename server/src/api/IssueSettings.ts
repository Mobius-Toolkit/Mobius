import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { errorBody } from "./Wire.ts";

export class IssueSettingConflict extends Schema.TaggedError<IssueSettingConflict>()(
  "IssueSettingConflict",
  { error: Schema.String },
) {}
export const IssueSettingConflictBody = errorBody(
  "IssueSettingConflict",
  IssueSettingConflict,
  409,
);

export class IssueSettingRefused extends Schema.TaggedError<IssueSettingRefused>()(
  "IssueSettingRefused",
  { error: Schema.String },
) {}
export const IssueSettingRefusedBody = errorBody("IssueSettingRefused", IssueSettingRefused, 422);

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));

// A field that the body leaves out is empty. An empty effort means that the Harness uses its own default or the model
// has no effort levels.
export const IssueSetting = Schema.Struct({ harness: text, model: text, effort: text });

const RecordBody = Schema.Struct({ record: Schema.String });

const IssuePath = {
  owner: Schema.String,
  name: Schema.String,
  number: Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int)),
};

const taskErrors = [BadRequestBody, IssueSettingRefusedBody, DatabaseError];
const workstreamErrors = [
  BadRequestBody,
  IssueSettingConflictBody,
  IssueSettingRefusedBody,
  DatabaseError,
];

const set = { params: IssuePath, payload: IssueSetting, success: RecordBody };
const clear = { params: IssuePath, success: RecordBody };

export class IssueSettingsApiGroup extends HttpApiGroup.make("issueSettings")
  .add(
    HttpApiEndpoint.put(
      "setTaskImplementer",
      "/api/repositories/:owner/:name/issues/:number/implementer",
      {
        ...set,
        error: taskErrors,
      },
    ),
    HttpApiEndpoint.delete(
      "clearTaskImplementer",
      "/api/repositories/:owner/:name/issues/:number/implementer",
      { ...clear, error: taskErrors },
    ),
    HttpApiEndpoint.put(
      "setWorkstreamImplementer",
      "/api/workstreams/:owner/:name/:number/implementer",
      { ...set, error: workstreamErrors },
    ),
    HttpApiEndpoint.delete(
      "clearWorkstreamImplementer",
      "/api/workstreams/:owner/:name/:number/implementer",
      { ...clear, error: workstreamErrors },
    ),
    HttpApiEndpoint.put("setWorkstreamLead", "/api/workstreams/:owner/:name/:number/lead", {
      ...set,
      error: workstreamErrors,
    }),
    HttpApiEndpoint.delete("clearWorkstreamLead", "/api/workstreams/:owner/:name/:number/lead", {
      ...clear,
      error: workstreamErrors,
    }),
    HttpApiEndpoint.put("setWorkstreamOperator", "/api/workstreams/:owner/:name/:number/operator", {
      ...set,
      error: workstreamErrors,
    }),
    HttpApiEndpoint.delete(
      "clearWorkstreamOperator",
      "/api/workstreams/:owner/:name/:number/operator",
      { ...clear, error: workstreamErrors },
    ),
  )
  .middleware(QueryErrors) {}

// role is implementer, lead or operator. refused is the reason of a refusal, or empty.
const BindingTarget = {
  role: Schema.String,
  repository: Schema.String,
  issue: Schema.Int,
};

export const NextBindingRequest = Schema.Struct(BindingTarget);

export const SetBindingRequest = Schema.Struct({
  ...BindingTarget,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

// level is task, workstream or role.
export const NextBinding = Schema.Struct({
  refused: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  level: Schema.String,
});

export const SessionBindingRequest = Schema.Struct({
  role: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.Int,
  setting: Schema.optional(
    Schema.Struct({ harness: Schema.String, model: Schema.String, effort: Schema.String }),
  ),
});

const bound = {
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
};

// next is the Role binding with the setting of the request over it, and it is empty with no setting.
export const SessionBindingAnswer = Schema.Struct({
  refused: Schema.String,
  ...bound,
  level: Schema.String,
  next: Schema.Struct(bound),
});

export const BindingRefusal = Schema.Struct({ refused: Schema.String });

// The Go roles call these routes. The proxy of the host sends no public request to them.
export class IssueBindingsApiGroup extends HttpApiGroup.make("issueBindings").add(
  HttpApiEndpoint.post("nextBinding", "/internal/issue-bindings/next", {
    payload: NextBindingRequest,
    success: NextBinding,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("sessionBinding", "/internal/issue-bindings/session", {
    payload: SessionBindingRequest,
    success: SessionBindingAnswer,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("setBinding", "/internal/issue-bindings/set", {
    payload: SetBindingRequest,
    success: BindingRefusal,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("clearBinding", "/internal/issue-bindings/clear", {
    payload: NextBindingRequest,
    success: BindingRefusal,
    error: DatabaseError,
  }),
) {}
