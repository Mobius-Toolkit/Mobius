import { Effect, Match } from "effect";
import { Command } from "foldkit";
import {
  clearTaskImplementer,
  clearWorkstreamImplementer,
  clearWorkstreamLead,
  clearWorkstreamOperator,
  listHarnesses,
  setTaskImplementer,
  setWorkstreamImplementer,
  setWorkstreamLead,
  setWorkstreamOperator,
} from "@/api/api.gen";
import { answer, request } from "@/lib/effects";
import { Message } from "./message";
import { IssueSetting, Target } from "./schemas";

export const FetchHarnesses = Command.define("FetchHarnesses", {
  messages: [Message.HarnessesLoaded, Message.LoginRequired, Message.HarnessesFailed],
  execute: request(() => listHarnesses()).pipe(
    Effect.map((res) => {
      if (res.status === 401) {
        return Message.LoginRequired();
      }
      if (res.status !== 200) {
        return Message.HarnessesFailed({ error: res.data.error });
      }
      return Message.HarnessesLoaded({ harnesses: res.data.data });
    }),
    Effect.catchTag("RequestFailed", (error) =>
      Effect.succeed(Message.HarnessesFailed({ error: error.message })),
    ),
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
