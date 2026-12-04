import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Transcript } from "../Transcript.ts";
import { Api } from "./Api.ts";

export const AgentsHandlers = HttpApiBuilder.group(
  Api,
  "agents",
  Effect.fn(function* (handlers) {
    const transcript = yield* Transcript;

    return handlers.handle("transcript", ({ params, query }) =>
      transcript.page(params.id, query.before ?? 0).pipe(Effect.map((data) => ({ data }))),
    );
  }),
);
