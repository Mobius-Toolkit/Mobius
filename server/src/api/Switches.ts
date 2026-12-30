import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope } from "./Wire.ts";

export const SwitchKind = Schema.Literals(["start", "merge", "repairs"]);

export const HeldWork = Schema.Struct({
  kind: SwitchKind,
  repository: Schema.String,
  issue: Schema.Int,
  title: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  workstreamTitle: Schema.String,
  heldAt: Schema.String,
});

// true means that the switch is on. held is the open issues with work that an off switch holds, the oldest first.
export const Switches = Schema.Struct({
  start: Schema.Boolean,
  merge: Schema.Boolean,
  repairs: Schema.Boolean,
  held: Schema.Array(HeldWork),
});

const RecordBody = Schema.Struct({ record: Schema.String });

export class SwitchesApiGroup extends HttpApiGroup.make("switches")
  .add(
    HttpApiEndpoint.get("getSwitches", "/api/switches", {
      success: Envelope(Switches),
      error: DatabaseError,
    }),
    HttpApiEndpoint.put("setSwitch", "/api/switches/:kind", {
      params: { kind: SwitchKind },
      payload: Schema.Struct({ on: Schema.Boolean }),
      success: RecordBody,
      error: [BadRequestBody, DatabaseError],
    }),
  )
  .middleware(QueryErrors) {}

// A value is true when the switch is off.
export const SwitchesOff = Schema.Struct({
  start: Schema.Boolean,
  merge: Schema.Boolean,
  repairs: Schema.Boolean,
});

export const SwitchHold = Schema.Struct({
  kind: SwitchKind,
  repository: Schema.String,
  issue: Schema.Int,
});

export const SwitchIssue = Schema.Struct({ repository: Schema.String, issue: Schema.Int });

const done = Schema.Struct({});

export class SwitchControlApiGroup extends HttpApiGroup.make("switchControl").add(
  HttpApiEndpoint.post("switchesOff", "/internal/switches/off", {
    success: SwitchesOff,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("holdWork", "/internal/switches/hold", {
    payload: SwitchHold,
    success: done,
    error: DatabaseError,
  }),
  HttpApiEndpoint.post("repairIssue", "/internal/switches/repair-issue", {
    payload: SwitchIssue,
    success: Schema.Struct({ repair: Schema.Boolean }),
    error: DatabaseError,
  }),
) {}
