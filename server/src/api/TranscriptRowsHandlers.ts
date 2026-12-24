import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { TranscriptWriter } from "../TranscriptWriter.ts";
import { Api } from "./Api.ts";

export const TranscriptRowsHandlers = HttpApiBuilder.group(
  Api,
  "transcriptRows",
  Effect.fn(function* (handlers) {
    const writer = yield* TranscriptWriter;

    return handlers.handle("addTranscriptRow", ({ payload }) =>
      writer.add(payload.session, payload.kind, payload.json, payload.folded).pipe(Effect.as({})),
    );
  }),
);
