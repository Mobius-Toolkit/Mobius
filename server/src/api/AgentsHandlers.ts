import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Agents } from "../Agents.ts";
import { Transcript } from "../Transcript.ts";
import { AgentsFailed } from "./Agents.ts";
import { Api } from "./Api.ts";

export const AgentsHandlers = HttpApiBuilder.group(
  Api,
  "agents",
  Effect.fn(function* (handlers) {
    const agents = yield* Agents;
    const transcript = yield* Transcript;

    return handlers
      .handle("listActiveAgents", () =>
        agents.active.pipe(
          Effect.catchTag("GoSocketError", (error) =>
            Effect.fail(new AgentsFailed({ error: error.message })),
          ),
          Effect.map((data) => ({ data })),
        ),
      )
      .handle("transcript", ({ params, query }) =>
        transcript.page(params.id, query.before ?? 0).pipe(Effect.map((data) => ({ data }))),
      );
  }),
);
