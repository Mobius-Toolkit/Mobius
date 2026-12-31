import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IssueCreate } from "../IssueCreate.ts";
import { Api } from "./Api.ts";

export const IssueCreateHandlers = HttpApiBuilder.group(
  Api,
  "issueCreate",
  Effect.fn(function* (handlers) {
    const create = yield* IssueCreate;

    return handlers
      .handle("addToCreate", ({ payload }) => create.addToCreate(payload))
      .handle("sendCreate", ({ payload }) =>
        create.sendCreate(payload).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("sendParent", ({ payload }) => create.sendParent(payload));
  }),
);
