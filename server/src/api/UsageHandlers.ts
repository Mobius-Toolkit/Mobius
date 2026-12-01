import { Effect } from "effect";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import { Usage } from "../Usage.ts";
import { Api } from "./Api.ts";
import { BadRequest, QueryErrors } from "./Usage.ts";

export const QueryErrorsLayer = HttpApiMiddleware.layerSchemaErrorTransform(QueryErrors, (error) =>
  Effect.fail(new BadRequest({ error: error.cause.message })),
);

export const UsageHandlers = HttpApiBuilder.group(
  Api,
  "usage",
  Effect.fn(function* (handlers) {
    const usage = yield* Usage;

    return handlers
      .handle("usage", ({ query }) => usage.usage(query).pipe(Effect.map((data) => ({ data }))))
      .handle("times", ({ query }) => usage.times(query).pipe(Effect.map((data) => ({ data }))))
      .handle("skills", ({ query }) => usage.skills(query).pipe(Effect.map((data) => ({ data }))))
      .handle("quality", ({ query }) =>
        usage.quality(query).pipe(Effect.map((data) => ({ data }))),
      );
  }),
);
