import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

// A kept session is the open Harness process of an Implementer round that a later round of the same task continues.
// row is the sessions row of the round that kept it. session is the id of its ACP session and key its MCP key. binding is
// the key of the Role binding of the process, and level is the level of that binding. state is the text that Go stores
// with the session and gives back at take. now is the time of the Go clock.
export const KeepSession = Schema.Struct({
  task: Schema.Int,
  row: Schema.Int,
  session: Schema.String,
  key: Schema.String,
  binding: Schema.String,
  level: Schema.String,
  state: Schema.String,
  now: Schema.DateTimeUtcFromString,
});

export const KeptSession = Schema.Struct({
  row: Schema.Int,
  session: Schema.String,
  key: Schema.String,
  state: Schema.String,
});

const task = Schema.Struct({ task: Schema.Int });

export class KeptApiGroup extends HttpApiGroup.make("kept")
  .add(
    HttpApiEndpoint.post("keepSession", "/internal/kept", {
      payload: KeepSession,
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  )
  .add(
    // takeKept removes the kept session of the task. It closes the session and gives none when the round cannot use it.
    HttpApiEndpoint.post("takeKept", "/internal/kept/take", {
      payload: Schema.Struct({
        task: Schema.Int,
        binding: Schema.String,
        now: Schema.DateTimeUtcFromString,
      }),
      success: Schema.Struct({ kept: Schema.NullOr(KeptSession) }),
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("closeKept", "/internal/kept/close", {
      payload: task,
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  )
  .add(
    // keptBinding gives the binding of the kept session of the task when it follows the Role.
    HttpApiEndpoint.post("keptBinding", "/internal/kept/binding", {
      payload: task,
      success: Schema.Struct({ binding: Schema.NullOr(Schema.String) }),
    }),
  )
  .add(
    // closeStaleKept closes each kept session that follows the Role and has no binding of the list.
    HttpApiEndpoint.post("closeStaleKept", "/internal/kept/close-stale", {
      payload: Schema.Struct({ bindings: Schema.Array(Schema.String) }),
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("closeKeptSessions", "/internal/kept/close-all", {
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  )
  .add(
    // expireKept closes each kept session whose keep time ended or whose Harness process ended.
    HttpApiEndpoint.post("expireKept", "/internal/kept/expire", {
      payload: Schema.Struct({ now: Schema.DateTimeUtcFromString }),
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  ) {}
