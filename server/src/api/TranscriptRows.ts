import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { Row } from "../transcript/Line.ts";
import { DatabaseError } from "./DatabaseError.ts";

// folded tells that the row is the first prompt of the session.
export const AddTranscriptRow = Schema.Struct({
  session: Schema.Int,
  kind: Row.fields.kind,
  json: Schema.String,
  folded: Schema.Boolean,
});

export class TranscriptRowsApiGroup extends HttpApiGroup.make("transcriptRows").add(
  HttpApiEndpoint.post("addTranscriptRow", "/internal/transcript-rows", {
    payload: AddTranscriptRow,
    success: Schema.Struct({}),
    error: DatabaseError,
  }),
) {}
