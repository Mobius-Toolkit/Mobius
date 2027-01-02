import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Workstreams } from "../Workstreams.ts";
import { Api } from "./Api.ts";

export const WorkstreamsHandlers = HttpApiBuilder.group(
  Api,
  "workstreams",
  Effect.fn(function* (handlers) {
    const workstreams = yield* Workstreams;

    return handlers
      .handle("setWorkstreamBrief", ({ payload }) =>
        workstreams.setBrief(payload.repository, payload.number, payload.brief).pipe(
          Effect.catchTag("GoSocketError", Effect.die),
          Effect.map((id) => ({ id })),
        ),
      )
      .handle("setWorkstreamTitle", ({ payload }) =>
        workstreams
          .setTitle(payload.repository, payload.number, payload.title)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("setWorkstreamLevel", ({ payload }) =>
        workstreams
          .setLevel(payload.repository, payload.number, payload.level)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("changeWorkstreamLevel", ({ payload }) =>
        workstreams
          .changeLevel(
            payload.repository,
            payload.number,
            payload.title,
            payload.level,
            payload.actor,
          )
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      )
      .handle("setWorkstreamEvergreen", ({ payload }) =>
        workstreams
          .setEvergreen(payload.repository, payload.number, payload.on)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      );
  }),
);
