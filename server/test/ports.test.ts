import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, type Scope } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { GoSocket } from "../src/GoSocket.ts";
import { Hangs } from "../src/Hangs.ts";
import { TranscriptWriter } from "../src/TranscriptWriter.ts";
import { McpHost } from "../src/McpHost.ts";
import { SessionTurns } from "../src/SessionTurns.ts";
import { testDatabase } from "./testDatabase.ts";

const firstPort = 20000;
const lastPort = 32767;

const fakeGoSocket = Layer.succeed(
  GoSocket,
  GoSocket.of({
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
    publishWorkstreams: Effect.void,
    publishPauses: Effect.void,
    publishSwitches: Effect.void,
    wakePoll: Effect.void,
    publishTranscriptRow: () => Effect.void,
    record: () => Effect.void,
    chatMessage: () => Effect.void,
    addReplyMessage: () => Effect.succeed(0),
    appendReplyMessage: () => Effect.void,
    deliver: () => Effect.void,
    sessionEnded: () => Effect.void,
    agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
    toolsList: () => Effect.succeed([]),
    toolsCall: () => Effect.succeed({ content: "", isError: false }),
    ghToken: () => Effect.succeed(""),
  }),
);

const hostLayer = McpHost.layer.pipe(
  Layer.provide(Hangs.layer.pipe(Layer.provide(TranscriptWriter.layer))),
  Layer.provide(SessionTurns.layer),
  Layer.provideMerge(fakeGoSocket),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provide(BunServices.layer),
);

const responseText = (response: HttpServerResponse.HttpServerResponse) =>
  response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "";

const sendPorts = Effect.fn("sendPorts")(function* (key: string, count: string) {
  const host = yield* McpHost;
  const request = HttpServerRequest.fromWeb(
    new Request(`http://mobius/ports/${key}?count=${encodeURIComponent(count)}`, {
      method: "POST",
    }),
  );
  const response = yield* host
    .handlePorts(key)
    .pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
  return { status: response.status, body: responseText(response) };
});

const portsOf = Effect.fn("portsOf")(function* (key: string, count: number) {
  const { status, body } = yield* sendPorts(key, String(count));
  assert.strictEqual(status, 200, `count=${count}: ${status} ${body}`);
  const lines = body
    .trimEnd()
    .split("\n")
    .filter((line) => line !== "");
  assert.strictEqual(lines.length, count, `body=${JSON.stringify(body)}`);
  return lines.map((line) => {
    const port = Number(line);
    assert.isTrue(Number.isInteger(port), `port line=${JSON.stringify(line)}`);
    return port;
  });
});

const requireFreeRange = (ports: ReadonlyArray<number>) => {
  const seen = new Set<number>();
  for (const port of ports) {
    assert.isAtLeast(port, firstPort);
    assert.isAtMost(port, lastPort);
    assert.isFalse(seen.has(port), `duplicate port ${port}`);
    seen.add(port);
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: { data() {} },
    });
    listener.stop(true);
  }
};

const runHost = <A, E>(effect: Effect.Effect<A, E, McpHost | Scope.Scope>) =>
  effect.pipe(Effect.provide(hostLayer), Effect.scoped);

describe("the ports route of the MCP host", () => {
  it.effect("gives one port or the number of ports of the count", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const key = yield* host.openPorts();

        const one = yield* portsOf(key, 1);
        const three = yield* portsOf(key, 3);

        requireFreeRange([...one, ...three]);
      }),
    ),
  );

  it.effect("gives two keys different ports", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const first = yield* host.openPorts();
        const second = yield* host.openKey({
          session: "1",
          role: "implementer",
          hasGhToken: false,
        });

        const got = [...(yield* portsOf(first, 2)), ...(yield* portsOf(second, 2))];

        requireFreeRange(got);
      }),
    ),
  );

  it.effect("keeps a held port away from another key until close and then reuses it", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const first = yield* host.openPorts();
        const second = yield* host.openPorts();
        const held = yield* portsOf(first, 2);

        const secondPorts = yield* portsOf(second, 1);
        assert.isFalse(held.includes(secondPorts[0] ?? -1));

        yield* host.closeKey(first);
        const third = yield* host.openPorts();
        const thirdPorts = yield* portsOf(third, 1);
        assert.strictEqual(thirdPorts[0], held[0]);
      }),
    ),
  );

  it.effect("gives no port that another process holds", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const opened = yield* host.openPorts();
        const first = (yield* portsOf(opened, 1))[0];
        assert.isDefined(first);
        yield* host.closeKey(opened);

        const got = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.listen({
              hostname: "127.0.0.1",
              port: first,
              socket: { data() {} },
            }),
          ),
          (listener) => Effect.sync(() => listener.stop(true)),
        ).pipe(
          Effect.flatMap(() =>
            Effect.gen(function* () {
              const next = yield* host.openPorts();
              return yield* portsOf(next, 1);
            }),
          ),
        );

        assert.notStrictEqual(got[0], first);
      }),
    ),
  );

  it.effect("answers 400 for a bad count and reserves no port", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const key = yield* host.openPorts();

        for (const count of ["", "0", "-1", "two"]) {
          const reply = yield* sendPorts(key, count);
          assert.strictEqual(reply.status, 400, `count=${JSON.stringify(count)}`);
        }

        const other = yield* host.openPorts();
        const otherPorts = yield* portsOf(other, 1);
        assert.strictEqual(otherPorts[0], firstPort);
      }),
    ),
  );

  it.effect("answers 503 when the range has too few free ports and reserves no port", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const key = yield* host.openPorts();
        const initial = yield* portsOf(key, 1);

        const total = lastPort - firstPort + 1;
        const reply = yield* sendPorts(key, String(total));

        assert.strictEqual(reply.status, 503);
        assert.strictEqual(
          reply.body,
          `the range ${firstPort}-${lastPort} has no ${total} free ports\n`,
        );

        const next = yield* portsOf(key, 1);
        assert.notStrictEqual(next[0], initial[0]);
      }),
    ),
  );

  it.effect("answers 404 for an unknown or closed key", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const closed = yield* host.openPorts();
        yield* host.closeKey(closed);

        for (const key of ["unknown", closed]) {
          const reply = yield* sendPorts(key, "1");
          assert.strictEqual(reply.status, 404, `key=${key}`);
        }
      }),
    ),
  );

  it.effect("serves ports and nothing else for a key of openPorts", () =>
    runHost(
      Effect.gen(function* () {
        const host = yield* McpHost;
        const key = yield* host.openPorts();
        yield* portsOf(key, 1);

        const mcpResponse = yield* host
          .handleMcp(key)
          .pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(`http://mobius/mcp/${key}`, { method: "POST", body: "{}" }),
              ),
            ),
          );
        const ghResponse = yield* host
          .handleGhToken(key)
          .pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(`http://mobius/gh-token/${key}`, { method: "GET" }),
              ),
            ),
          );

        assert.strictEqual(mcpResponse.status, 404);
        assert.strictEqual(ghResponse.status, 404);
      }),
    ),
  );
});
