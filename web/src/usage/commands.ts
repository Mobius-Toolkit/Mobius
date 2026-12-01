import { DateTime, Effect, Schema } from "effect";
import { Command } from "foldkit";
import { FetchHttpClient, type HttpClientError, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { replaceUrl } from "@/lib/navigation";
import { usageSearchToQuery } from "@/app/route";
import { groupOptions, qualityGroups, skillGroups } from "@/lib/usage";
import { Message } from "./message";
import { groupFieldsOf, Range, Search } from "./model";

const copy = (values: readonly string[] | undefined) =>
  values === undefined ? undefined : [...values];

const timeOf = (time: number) => DateTime.makeUnsafe(time);

function usageParams(search: Search, range: Range, timeZone: string) {
  const fields = groupFieldsOf(search, groupOptions);
  return {
    from: timeOf(range.from),
    to: timeOf(range.to),
    tz: timeZone,
    harness: copy(search.harness),
    model: copy(search.model),
    modelVersion: copy(search.modelVersion),
    effort: copy(search.effort),
    role: copy(search.role),
    repository: copy(search.repository),
    group: fields.length > 0 ? fields : undefined,
  };
}

type UsageClient = HttpApiClient.ForApi<typeof Api>["usage"];
type UsageError = Effect.Error<ReturnType<UsageClient["usage"]>>;

const unreadable = "The server sent an answer that Mobius cannot read.";

const ErrorBody = Schema.Struct({ error: Schema.String });

// A status that the route does not declare, for example 401 and 502 of the Go host, has the body {"error": message}.
const httpFailure = (request: number, error: HttpClientError.HttpClientError) => {
  const { reason } = error;
  if (reason._tag !== "DecodeError" && reason._tag !== "StatusCodeError") {
    return Effect.succeed(Message.LoadFailed({ request, error: "No network connection." }));
  }
  const { response } = reason;
  switch (response.status) {
    case 200:
      return Effect.succeed(Message.LoadFailed({ request, error: unreadable }));
    case 401:
      return Effect.succeed(Message.LoadLoginRequired({ request }));
    default:
      return HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
        Effect.map((body) => Message.LoadFailed({ request, error: body.error })),
        Effect.orElseSucceed(() =>
          Message.LoadFailed({
            request,
            error: `The server is not available (${response.status}).`,
          }),
        ),
      );
  }
};

const load = <A, Loaded extends Message>(
  request: number,
  fetch: (client: UsageClient) => Effect.Effect<A, UsageError>,
  loaded: (data: A) => Loaded,
) =>
  HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => fetch(client.usage)),
    Effect.map(loaded),
    Effect.catchTags({
      BadRequest: (error) => Effect.succeed(Message.LoadFailed({ request, error: error.error })),
      DatabaseError: () =>
        Effect.succeed(Message.LoadFailed({ request, error: "The server cannot read the usage." })),
      HttpClientError: (error) => httpFailure(request, error),
      SchemaError: () => Effect.succeed(Message.LoadFailed({ request, error: unreadable })),
    }),
    Effect.provide(FetchHttpClient.layer),
  );

const args = {
  request: Schema.Number,
  search: Search,
  range: Range,
  timeZone: Schema.String,
};

export const FetchUsage = Command.define("FetchUsage", {
  args,
  messages: [Message.LoadedUsage, Message.LoadLoginRequired, Message.LoadFailed],
  execute: ({ request, search, range, timeZone }) =>
    load(
      request,
      (client) => client.usage({ query: usageParams(search, range, timeZone) }),
      (res) => Message.LoadedUsage({ request, usage: res.data, range }),
    ),
});

export const FetchTimes = Command.define("FetchTimes", {
  args,
  messages: [Message.LoadedTimes, Message.LoadLoginRequired, Message.LoadFailed],
  execute: ({ request, search, range, timeZone }) =>
    load(
      request,
      (client) => client.times({ query: usageParams(search, range, timeZone) }),
      (res) => Message.LoadedTimes({ request, times: res.data, range }),
    ),
});

export const FetchSkills = Command.define("FetchSkills", {
  args,
  messages: [Message.LoadedSkills, Message.LoadLoginRequired, Message.LoadFailed],
  execute: ({ request, search, range }) => {
    const fields = groupFieldsOf(search, skillGroups);
    return load(
      request,
      (client) =>
        client.skills({
          query: {
            from: timeOf(range.from),
            to: timeOf(range.to),
            harness: copy(search.harness),
            role: copy(search.role),
            repository: copy(search.repository),
            source: copy(search.source),
            group: fields.length > 0 ? fields : undefined,
          },
        }),
      (res) => Message.LoadedSkills({ request, skills: res.data }),
    );
  },
});

export const FetchQuality = Command.define("FetchQuality", {
  args,
  messages: [Message.LoadedQuality, Message.LoadLoginRequired, Message.LoadFailed],
  execute: ({ request, search, range, timeZone }) => {
    const fields = groupFieldsOf(search, qualityGroups);
    return load(
      request,
      (client) =>
        client.quality({
          query: {
            from: timeOf(range.from),
            to: timeOf(range.to),
            tz: timeZone,
            harness: copy(search.harness),
            model: copy(search.model),
            effort: copy(search.effort),
            repository: copy(search.repository),
            group: fields.length > 0 ? fields : undefined,
          },
        }),
      (res) => Message.LoadedQuality({ request, quality: res.data, range }),
    );
  },
});

export const ChangeSearch = Command.define("ChangeSearch", {
  args: { search: Search },
  messages: [Message.CompletedChangeSearch],
  execute: ({ search }) => {
    const url = `/usage${usageSearchToQuery(search)}`;
    return replaceUrl(url).pipe(Effect.as(Message.CompletedChangeSearch()));
  },
});

export const RequestLogin = Command.define("RequestLogin", {
  messages: [Message.CompletedRequestLogin],
  execute: Effect.sync(() => {
    window.dispatchEvent(new CustomEvent("mobius:login"));
  }).pipe(Effect.as(Message.CompletedRequestLogin())),
});
