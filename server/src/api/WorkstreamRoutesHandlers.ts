import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { GoSocket } from "../GoSocket.ts";
import type { OwnerRecord } from "../IssueBindings.ts";
import { WorkstreamRoutes } from "../WorkstreamRoutes.ts";
import { Api } from "./Api.ts";

export const WorkstreamRoutesHandlers = HttpApiBuilder.group(
  Api,
  "workstreamRoutes",
  Effect.fn(function* (handlers) {
    const routes = yield* WorkstreamRoutes;
    const goSocket = yield* GoSocket;

    const answer = (record: OwnerRecord) =>
      goSocket.record(record).pipe(Effect.as({ record: record.text }));

    return handlers
      .handle("listWorkstreams", () => routes.list.pipe(Effect.map((data) => ({ data }))))
      .handle("listWaitingWorkstreams", () => routes.waiting.pipe(Effect.map((data) => ({ data }))))
      .handle("setAutopilot", ({ params, payload }) =>
        routes
          .setAutopilot(`${params.owner}/${params.name}`, params.number, payload.level)
          .pipe(Effect.flatMap(answer)),
      )
      .handle("setEvergreen", ({ params, payload }) =>
        routes
          .setEvergreen(`${params.owner}/${params.name}`, params.number, payload.on)
          .pipe(Effect.flatMap(answer)),
      )
      .handle("completeWorkstream", ({ params }) =>
        routes
          .complete(`${params.owner}/${params.name}`, params.number)
          .pipe(Effect.flatMap(answer)),
      )
      .handle("getWorkstreamDetails", ({ params }) =>
        routes
          .details(`${params.owner}/${params.name}`, params.number)
          .pipe(Effect.map((data) => ({ data }))),
      )
      .handle("workstreamClosure", ({ params }) =>
        routes
          .closure(`${params.owner}/${params.name}`, params.number)
          .pipe(Effect.map((data) => ({ data }))),
      )
      .handle("closeWorkstream", ({ params }) =>
        routes
          .closeWontDo(`${params.owner}/${params.name}`, params.number)
          .pipe(Effect.flatMap(answer)),
      );
  }),
);
