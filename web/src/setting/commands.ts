import { Effect, Match } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import {
  clearTaskImplementer,
  clearWorkstreamImplementer,
  clearWorkstreamLead,
  clearWorkstreamOperator,
  setTaskImplementer,
  setWorkstreamImplementer,
  setWorkstreamLead,
  setWorkstreamOperator,
} from "@/api/api.gen";
import { answer } from "@/lib/effects";
import { Message } from "./message";
import { IssueSetting, Target } from "./schemas";

export const FetchHarnesses = Command.define("FetchHarnesses", {
  messages: [Message.HarnessesLoaded, Message.LoginRequired, Message.HarnessesFailed],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.harnesses.listHarnesses()),
    Effect.map((res) => Message.HarnessesLoaded({ harnesses: res.data })),
    Effect.catchTags({
      HttpClientError: (error) =>
        failureOf(error).pipe(
          Effect.map(({ status, error: text }) =>
            status === 401
              ? Message.LoginRequired()
              : Message.HarnessesFailed({ error: text || unavailable(status) }),
          ),
        ),
      SchemaError: () => Effect.succeed(Message.HarnessesFailed({ error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  ),
});

export const SaveSetting = Command.define("SaveSetting", {
  args: { target: Target, setting: IssueSetting },
  messages: [Message.Saved, Message.LoginRequired, Message.Failed],
  execute: ({ target, setting }) =>
    answer(
      () =>
        Match.value(target).pipe(
          Match.tag("Task", ({ owner, name, number }) =>
            setTaskImplementer(owner, name, number, setting),
          ),
          Match.tag("Lead", ({ owner, name, number }) =>
            setWorkstreamLead(owner, name, number, setting),
          ),
          Match.tag("WorkstreamImplementer", ({ owner, name, number }) =>
            setWorkstreamImplementer(owner, name, number, setting),
          ),
          Match.tag("Operator", ({ owner, name, number }) =>
            setWorkstreamOperator(owner, name, number, setting),
          ),
          Match.exhaustive,
        ),
      {
        done: () => Message.Saved({ setting }),
        login: Message.LoginRequired,
        failed: (error) => Message.Failed({ error }),
      },
    ),
});

export const ClearSetting = Command.define("ClearSetting", {
  args: { target: Target },
  messages: [Message.Cleared, Message.LoginRequired, Message.Failed],
  execute: ({ target }) =>
    answer(
      () =>
        Match.value(target).pipe(
          Match.tag("Task", ({ owner, name, number }) => clearTaskImplementer(owner, name, number)),
          Match.tag("Lead", ({ owner, name, number }) => clearWorkstreamLead(owner, name, number)),
          Match.tag("WorkstreamImplementer", ({ owner, name, number }) =>
            clearWorkstreamImplementer(owner, name, number),
          ),
          Match.tag("Operator", ({ owner, name, number }) =>
            clearWorkstreamOperator(owner, name, number),
          ),
          Match.exhaustive,
        ),
      {
        done: () => Message.Cleared(),
        login: Message.LoginRequired,
        failed: (error) => Message.Failed({ error }),
      },
    ),
});
