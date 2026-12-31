import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Trust } from "../Trust.ts";
import { Api } from "./Api.ts";

export const TrustHandlers = HttpApiBuilder.group(
  Api,
  "trust",
  Effect.fn(function* (handlers) {
    const trust = yield* Trust;

    return handlers.handle("trustedAuthors", ({ payload }) =>
      Effect.succeed({ trusted: trust.trustedAuthors(payload.appSlug, payload.logins) }),
    );
  }),
);
