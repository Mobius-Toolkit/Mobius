import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

export const ChangeCopiedLabels = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
});

export class CopyStateApiGroup extends HttpApiGroup.make("copyState").add(
  HttpApiEndpoint.post("changeCopiedLabels", "/internal/copy/change-labels", {
    payload: ChangeCopiedLabels,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
) {}
