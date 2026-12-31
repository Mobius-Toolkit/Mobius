import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { WorkstreamCreate } from "../WorkstreamCreate.ts";
import { Api } from "./Api.ts";

export const WorkstreamCreateHandlers = HttpApiBuilder.group(
  Api,
  "workstreamCreate",
  Effect.fn(function* (handlers) {
    const create = yield* WorkstreamCreate;

    return handlers
      .handle("addWorkstreamToCreate", ({ payload }) => create.add(payload))
      .handle("sendWorkstreamCreate", ({ payload }) =>
        create.send(payload).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("dropWorkstreamCreate", ({ payload }) => create.drop(payload).pipe(Effect.as({})));
  }),
);
