import { Effect, Match, Option, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { showRecord } from "@/lib/notice";
import { Message } from "./message";

const fetchPage = (id: number, before?: number) =>
  HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.agents.transcript({ params: { id }, query: { before } })),
    Effect.map((res) => res.data),
    Effect.provide(FetchHttpClient.layer),
  );

type PageError = Effect.Error<ReturnType<typeof fetchPage>>;

const failureMessage = (error: PageError) =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      BadRequest: ({ error: text }) => Effect.succeed(Message.LoadFailed({ error: text })),
      DatabaseError: () =>
        Effect.succeed(Message.LoadFailed({ error: "The server cannot read the log." })),
      SchemaError: () => Effect.succeed(Message.LoadFailed({ error: unreadable })),
      HttpClientError: (httpError) =>
        failureOf(httpError).pipe(
          Effect.map(({ status, error: text }) =>
            status === 401
              ? Message.LoginRequired()
              : Message.LoadFailed({ error: text || unavailable(status) }),
          ),
        ),
    }),
  );

// The first load gets the newest page. A load after a reconnect gets pages until one has the last line that the log got
// before.
export const FetchLog = Command.define("FetchLog", {
  args: { id: Schema.Number, known: Schema.Option(Schema.Number) },
  messages: [Message.Loaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ id, known }) =>
    Effect.gen(function* () {
      const newest = yield* fetchPage(id);
      const pages = [newest];
      if (Option.isSome(known)) {
        while (pages[0].older && pages[0].lines[0].id > known.value) {
          pages.unshift(yield* fetchPage(id, pages[0].lines[0].id));
        }
      }
      return Message.Loaded({
        lines: pages.flatMap((page) => page.lines),
        older: newest.older,
        initial: Option.isNone(known),
      });
    }).pipe(Effect.catch(failureMessage)),
});

export const FetchOlder = Command.define("FetchOlder", {
  args: { id: Schema.Number, before: Schema.Number },
  messages: [Message.OlderLoaded, Message.LoginRequired, Message.LoadFailed],
  execute: ({ id, before }) =>
    fetchPage(id, before).pipe(
      Effect.map((page) => Message.OlderLoaded({ lines: page.lines, older: page.older })),
      Effect.catch(failureMessage),
    ),
});

export const StartCheck = Command.define("StartCheck", {
  args: { id: Schema.Number },
  messages: [Message.StartedCheck, Message.LoginRequired, Message.StartCheckFailed],
  execute: ({ id }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((client) => client.startCheck.startCheck({ params: { id } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.StartedCheck();
      }),
      Effect.catchTags({
        CheckNotWaiting: ({ error }) => Effect.succeed(Message.StartCheckFailed({ error })),
        CheckFailed: ({ error }) => Effect.succeed(Message.StartCheckFailed({ error })),
        DatabaseError: () =>
          Effect.succeed(Message.StartCheckFailed({ error: "The server cannot start the check." })),
        HttpClientError: (error) =>
          failureOf(error).pipe(
            Effect.map(({ status, error: text }) =>
              status === 401
                ? Message.LoginRequired()
                : Message.StartCheckFailed({ error: text || unavailable(status) }),
            ),
          ),
        SchemaError: () => Effect.succeed(Message.StartCheckFailed({ error: unreadable })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
});
