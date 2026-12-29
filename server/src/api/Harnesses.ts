import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { Envelope } from "./Wire.ts";

export const ModelChoice = Schema.Struct({
  model: Schema.String,
  efforts: Schema.Array(Schema.String),
});

// models is empty when the read failed, and error is the reason of the failed read, or empty.
export const HarnessChoices = Schema.Struct({
  harness: Schema.String,
  models: Schema.Array(ModelChoice),
  error: Schema.String,
});

export const EffortCheck = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

// refused is true when the read of the Harness ended with success, has the model, and gives no such effort for it.
export const EffortChecked = Schema.Struct({ refused: Schema.Boolean });

export class HarnessesApiGroup extends HttpApiGroup.make("harnesses").add(
  HttpApiEndpoint.get("listHarnesses", "/api/harnesses", {
    success: Envelope(Schema.Array(HarnessChoices)),
  }),
) {}

export class HarnessReadsApiGroup extends HttpApiGroup.make("harnessReads").add(
  HttpApiEndpoint.post("readHarnesses", "/internal/harnesses/read", {
    success: Schema.Struct({}),
  }),
  HttpApiEndpoint.post("checkEffort", "/internal/harnesses/check-effort", {
    payload: EffortCheck,
    success: EffortChecked,
  }),
) {}
