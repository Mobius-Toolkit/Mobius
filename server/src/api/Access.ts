import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { SlotWait } from "./Slots.ts";

export const AccessKey = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

// hold is null when the access check of the key passed.
export const AccessHold = Schema.Struct({ hold: Schema.NullOr(SlotWait) });

export const AccessBinding = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
});

export const AccessCheckRequest = Schema.Struct({ current: AccessBinding, next: AccessBinding });

// refused is the reason that the access check of next fails, or an empty text.
export const AccessChecked = Schema.Struct({ refused: Schema.String });

export class AccessApiGroup extends HttpApiGroup.make("access").add(
  HttpApiEndpoint.post("accessHold", "/internal/access/hold", {
    payload: AccessKey,
    success: AccessHold,
  }),
  HttpApiEndpoint.post("accessCheck", "/internal/access/check", {
    payload: AccessCheckRequest,
    success: AccessChecked,
  }),
) {}
