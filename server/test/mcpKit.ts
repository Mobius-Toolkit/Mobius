import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { ConfigProvider, Context, Effect, Layer, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { GoSocket } from "../src/GoSocket.ts";
import { McpOAuth } from "../src/McpOAuth.ts";
import { McpServers } from "../src/McpServers.ts";
import type { OwnerRecord } from "../src/McpServers.ts";
import { testDatabase } from "./testDatabase.ts";

export const uiURL = "https://mobius.example.com";

export class GoCalls extends Context.Service<
  GoCalls,
  { readonly records: Ref.Ref<ReadonlyArray<OwnerRecord>>; readonly publishes: Ref.Ref<number> }
>()("mobius/server/test/GoCalls") {
  static readonly layer = Layer.effect(
    GoCalls,
    Effect.all({ records: Ref.make<ReadonlyArray<OwnerRecord>>([]), publishes: Ref.make(0) }),
  );
}

const fakeGoSocket = Layer.effect(
  GoSocket,
  Effect.gen(function* () {
    const calls = yield* GoCalls;
    return GoSocket.of({
      skillRepository: () => Effect.die("unused"),
      skillNamesEver: () => Effect.die("unused"),
      issueRepository: () => Effect.die("unused"),
      dispatchCiTask: () => Effect.die("unused"),
      startCiImplementer: () => Effect.die("unused"),
      publishCIStops: Effect.void,
      sendOutgoing: () => Effect.die("unused"),
      setCopiedIssueState: () => Effect.die("unused"),
      applyStateLabels: () => Effect.die("unused"),
      addStartedRecord: () => Effect.die("unused"),
      applyLevel: () => Effect.die("unused"),
      setLevel: () => Effect.die("unused"),
      creatorClosed: () => Effect.die("unused"),
      publishRecurringTasks: () => Effect.die("unused"),
      stopWorkstream: () => Effect.die("unused"),
      publishWorkstreams: Ref.update(calls.publishes, (count) => count + 1),
      publishPauses: Effect.void,
      publishSwitches: Effect.void,
      wakePoll: Effect.void,
      publishTranscriptRow: () => Effect.void,
      record: (record) => Ref.update(calls.records, (records) => [...records, record]),
      chatMessage: () => Effect.void,
      addReplyMessage: () => Effect.succeed(0),
      appendReplyMessage: () => Effect.void,
      deliver: () => Effect.void,
      sessionEnded: () => Effect.void,
      agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
    });
  }),
).pipe(Layer.provideMerge(GoCalls.layer));

// The MCP services over a migrated database with an open Workstream owner/shop#12, a fake go.sock and the ui_url
// uiURL (or no ui_url when it is empty).
export const mcpServices = (ui: string = uiURL) =>
  Layer.mergeAll(McpServers.layer, McpOAuth.layer).pipe(
    Layer.provideMerge(fakeGoSocket),
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON`;
          yield* sql`INSERT INTO workstreams (repository, number, state) VALUES ('owner/shop', 12, 'open')`;
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.unwrap(
        testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_UI_URL: ui }))),
    Layer.provide(BunServices.layer),
  );

export const filesBody = {
  name: "files",
  kind: "stdio",
  command: "files-server",
  args: ["--root", "/srv"],
  headers: [],
  url: "",
  env: [{ name: "FILES_KEY", value: "env-secret" }],
};

export const makeadirBody = {
  name: "makeadir",
  kind: "http",
  url: "https://makeadir.example.com/mcp",
  headers: [
    { name: "Authorization", value: "Bearer secret-token" },
    { name: "X-Site", value: "site-secret" },
  ],
  command: "",
  args: [],
  env: [],
};
