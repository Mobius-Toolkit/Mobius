import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const AccessKey = Schema.Struct({
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
});

export const AccessStatesRequest = Schema.Struct({ keys: Schema.Array(AccessKey) });

// checked is false when the key has no result. reason is the error text of the Harness when the check failed.
export const AccessState = Schema.Struct({
  checked: Schema.Boolean,
  passed: Schema.Boolean,
  reason: Schema.String,
});

export const AccessStates = Schema.Struct({ states: Schema.Array(AccessState) });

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
  HttpApiEndpoint.post("accessStates", "/internal/access/states", {
    payload: AccessStatesRequest,
    success: AccessStates,
  }),
  HttpApiEndpoint.post("accessCheck", "/internal/access/check", {
    payload: AccessCheckRequest,
    success: AccessChecked,
  }),
) {}
