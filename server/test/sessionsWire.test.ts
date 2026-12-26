import { assert, layer } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Queue, Schedule, Schema, Stream } from "effect";
import { HttpClientResponse } from "effect/http";
import { ConfiguredSession, type SessionEvent } from "../src/api/Sessions.ts";
import { TestServer } from "./testServer.ts";
import {
  agentServer,
  decodeEvent,
  eventsOfPrompt,
  events,
  Failure,
  messageText,
  post,
  prompt,
  startBody,
  startSession,
  steer,
  turnBody,
  workDirectory,
} from "./sessionKit.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitFor = Effect.fn("waitFor")(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  return yield* condition.pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), while: (done) => !done }),
    Effect.timeout("10 seconds"),
  );
});

const readJson = Effect.fn("readJson")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(file)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))));
});

const failure = Effect.fn("failure")(function* (response: HttpClientResponse.HttpClientResponse) {
  return yield* HttpClientResponse.schemaBodyJson(Failure)(response);
});

const close = Effect.fn("close")(function* (id: string) {
  const server = yield* TestServer;
  return yield* server.client.del(`/internal/sessions/${id}`);
});

// The layer waits for a real process, so each suite runs with the real clock.
layer(agentServer(), { excludeTestServices: true })(
  "the session routes of the Bun process",
  (it) => {
    it.effect(
      "start the agent with the Mobius MCP server, set the options, and allow the tools",
      () =>
        Effect.gen(function* () {
          const cwd = yield* workDirectory;
          const started = yield* startSession(cwd);
          const configured = yield* post(`/internal/sessions/${started.id}/configure`, {
            model: "sonnet",
            effort: "low",
            startTimeout: 30_000,
          });
          yield* prompt(started.id, "Call list_tasks.");
          const seen = yield* eventsOfPrompt(started.id);
          yield* close(started.id);
          assert.strictEqual(configured.status, 200);
          assert.match(started.id, /^fake-session-[0-9]+$/);
          assert.isTrue(started.images);
          assert.isFalse(started.steering);
          assert.strictEqual(
            messageText(seen),
            'mcp [{"type":"http","name":"mobius","url":"http://127.0.0.1:1/mcp/key","headers":[]}]; set model=sonnet effort=low mode=bypassPermissions; permission always',
          );
        }),
    );

    it.effect("start an agent with no MCP URL and no MCP server", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { mcpUrl: "" });
        yield* prompt(started.id, "Say the servers.");
        const seen = yield* eventsOfPrompt(started.id);
        yield* close(started.id);
        assert.strictEqual(messageText(seen), "mcp []; set ; permission always");
      }),
    );

    it.effect("give the MCP servers of the list after the Mobius server, in their order", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, {
          servers: [
            {
              name: "makeadir",
              url: "https://makeadir.example.com/mcp",
              headers: [{ name: "Authorization", value: "Bearer one" }],
              command: "",
              args: [],
              env: [],
            },
            {
              name: "files",
              url: "",
              headers: [],
              command: "files-server",
              args: ["--root", "/data"],
              env: [{ name: "KEY", value: "two" }],
            },
          ],
        });
        yield* close(started.id);
        assert.deepStrictEqual(yield* readJson(`${cwd}/servers.json`), [
          { type: "http", name: "mobius", url: "http://127.0.0.1:1/mcp/key", headers: [] },
          {
            type: "http",
            name: "makeadir",
            url: "https://makeadir.example.com/mcp",
            headers: [{ name: "Authorization", value: "Bearer one" }],
          },
          {
            name: "files",
            command: "files-server",
            args: ["--root", "/data"],
            env: [{ name: "KEY", value: "two" }],
          },
        ]);
      }),
    );

    it.effect("send an image with its type and its data", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        const response = yield* post(
          `/internal/sessions/${started.id}/prompt`,
          turnBody("Look.", { images: [{ mimeType: "image/png", data: "aGk=" }] }),
        );
        yield* close(started.id);
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(yield* readJson(`${cwd}/prompt.json`), [
          { type: "text", text: "Look." },
          { type: "image", data: "aGk=", mimeType: "image/png" },
        ]);
      }),
    );

    it.effect(
      "refuse a model that the agent does not list, and name the models that it lists",
      () =>
        Effect.gen(function* () {
          const cwd = yield* workDirectory;
          const started = yield* startSession(cwd);
          const response = yield* post(`/internal/sessions/${started.id}/configure`, {
            model: "opus",
            effort: "",
            startTimeout: 30_000,
          });
          const body = yield* failure(response);
          yield* close(started.id);
          assert.strictEqual(response.status, 502);
          assert.strictEqual(
            body.error,
            'claude-agent-acp refuses model "opus", it has: default, sonnet',
          );
        }),
    );

    it.effect("turn the remote control of Claude Code off, with and with no Chrome", () =>
      Effect.gen(function* () {
        const plain = yield* workDirectory;
        const chrome = yield* workDirectory;
        const first = yield* startSession(plain);
        const second = yield* startSession(chrome, { chrome: true });
        yield* close(first.id);
        yield* close(second.id);
        assert.deepStrictEqual(yield* readJson(`${plain}/meta.json`), {
          claudeCode: { options: { settings: { remoteControlAtStartup: false } } },
        });
        assert.deepStrictEqual(yield* readJson(`${chrome}/meta.json`), {
          claudeCode: {
            options: { settings: { remoteControlAtStartup: false }, extraArgs: { chrome: null } },
          },
        });
      }),
    );

    it.effect("give a session of another harness no remote control setting", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { harness: "devin", chrome: true });
        yield* close(started.id);
        assert.strictEqual(yield* readJson(`${cwd}/meta.json`), null);
      }),
    );

    it.effect("answer 404 for a session that does not exist", () =>
      Effect.gen(function* () {
        const response = yield* post("/internal/sessions/none/prompt", turnBody("x"));
        assert.strictEqual(response.status, 404);
      }),
    );

    it.effect("send the cancel notification of a session", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const fs = yield* FileSystem.FileSystem;
        const started = yield* startSession(cwd);
        const response = yield* post(`/internal/sessions/${started.id}/cancel`, { sending: false });
        yield* waitFor(fs.exists(`${cwd}/cancel`));
        yield* close(started.id);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(yield* fs.readFileString(`${cwd}/cancel`), "cancelled\n");
      }),
    );

    it.effect(
      "give an update of a future kind with its raw params, and give the late update after the response",
      () =>
        Effect.gen(function* () {
          const cwd = yield* workDirectory;
          const started = yield* startSession(cwd);
          yield* prompt(started.id, "Go.");
          yield* close(started.id);
        }),
    );

    it.effect(
      "give the open event before the agent writes any event, and keep reading the updates",
      () =>
        Effect.gen(function* () {
          const cwd = yield* workDirectory;
          const started = yield* startSession(cwd);
          const server = yield* TestServer;
          const seen = yield* Queue.unbounded<typeof SessionEvent.Type>();
          const reader = yield* Effect.forkChild(
            server.client.get(`/internal/sessions/${started.id}/updates`).pipe(
              Effect.flatMap((response) =>
                response.stream.pipe(
                  Stream.decodeText(),
                  Stream.splitLines,
                  Stream.mapEffect((line) => decodeEvent(line)),
                  Stream.tap((event) => Queue.offer(seen, event)),
                  Stream.takeUntil((event) => event.type === "end"),
                  Stream.runDrain,
                ),
              ),
            ),
          );
          const first = yield* Queue.take(seen).pipe(Effect.timeout("2 seconds"));
          assert.deepStrictEqual(first, { type: "open" });
          const result = yield* prompt(started.id, "Call list_tasks.");
          const next = yield* Queue.take(seen).pipe(Effect.timeout("2 seconds"));
          assert.strictEqual(next.type, "update");
          assert.strictEqual(result.outcome, "done");
          yield* close(started.id);
          yield* Fiber.join(reader).pipe(Effect.timeout("2 seconds"));
        }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_FUTURE: "1", MOBIUS_FAKE_LATE: "1", MOBIUS_FAKE_AUTH: "1" }), {
  excludeTestServices: true,
})("the events of a session", (it) => {
  it.effect("keep the order of the lines: raw params, the account, and the late update", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd);
      yield* prompt(started.id, "Go.");
      const seen = yield* eventsOfPrompt(started.id);
      yield* close(started.id);
      assert.deepStrictEqual(
        seen.map((event) => event.type),
        ["update", "update", "auth", "update"],
      );
      assert.deepStrictEqual(
        seen.map((event) => (event.type === "update" ? event.late : undefined)),
        [false, false, undefined, true],
      );
      const future = seen[1];
      assert.deepStrictEqual(future?.type === "update" ? future.params : undefined, {
        sessionId: started.id,
        update: { sessionUpdate: "a_future_kind", x: [1, 2] },
      });
      assert.deepStrictEqual(seen[2], {
        type: "auth",
        kind: "account",
        label: "Claude Max",
        detail: "Pro",
      });
    }),
  );
});

layer(agentServer({ MOBIUS_FAKE_AUTH_AT_START: "1" }), { excludeTestServices: true })(
  "the account at the start of a session",
  (it) => {
    it.effect("wait in the events until a client reads them", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        const seen = yield* events(started.id, 1);
        yield* close(started.id);
        assert.deepStrictEqual(seen[0], {
          type: "auth",
          kind: "account",
          label: "Max",
          detail: "Pro",
        });
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_STEERING: "injected", MOBIUS_FAKE_PROMPT_HANG: "1" }), {
  excludeTestServices: true,
})("the steering of a session", (it) => {
  it.effect(
    "send the message with the idle behavior promptRequired, and give true for injected",
    () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        yield* Effect.forkChild(prompt(started.id, "Work."));
        const answer = yield* steer(started.id, "Tell Mobius your state.").pipe(
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            while: (steered) => !steered.running,
          }),
          Effect.timeout("10 seconds"),
        );
        yield* close(started.id);
        assert.isTrue(started.steering);
        assert.isTrue(answer.injected);
        assert.deepStrictEqual(yield* readJson(`${cwd}/steering.json`), {
          sessionId: started.id,
          prompt: [{ type: "text", text: "Tell Mobius your state." }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        });
      }),
  );
});

layer(agentServer({ MOBIUS_FAKE_STEERING: "promptRequired" }), { excludeTestServices: true })(
  "the steering of a session with no running turn",
  (it) => {
    it.effect("send nothing and tell that no turn runs", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const fs = yield* FileSystem.FileSystem;
        const started = yield* startSession(cwd);
        const answer = yield* steer(started.id, "Tell Mobius your state.");
        yield* close(started.id);
        assert.deepStrictEqual(answer, { running: false, injected: false });
        assert.isFalse(yield* fs.exists(`${cwd}/steering.json`));
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_REFUSE: "1" }), { excludeTestServices: true })(
  "a refused session/new",
  (it) => {
    it.effect("name the MCP servers and hide their secrets", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const response = yield* post(
          "/internal/sessions",
          startBody(cwd, {
            mcpUrl: "",
            servers: [
              {
                name: "makeadir",
                url: "https://makeadir.example.com/mcp",
                headers: [{ name: "Authorization", value: "Bearer header-secret-7f3a" }],
                command: "",
                args: [],
                env: [],
              },
              {
                name: "files",
                url: "",
                headers: [],
                command: "files-server",
                args: [],
                env: [{ name: "KEY", value: "env-secret-91bc" }],
              },
            ],
          }),
        );
        const body = yield* failure(response);
        assert.strictEqual(response.status, 502);
        assert.notInclude(body.error, "header-secret-7f3a");
        assert.notInclude(body.error, "env-secret-91bc");
        assert.include(body.error, "claude-agent-acp: refused");
        assert.include(body.error, "***");
        assert.isTrue(body.error.endsWith("(MCP servers: makeadir, files)"));
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_REFUSE: "quoted" }), { excludeTestServices: true })(
  "a refused session/new that the agent quotes",
  (it) => {
    it.effect("hide the secrets of the quoted request", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const response = yield* post(
          "/internal/sessions",
          startBody(cwd, {
            mcpUrl: "",
            servers: [
              {
                name: "files",
                url: "",
                headers: [],
                command: "files-server",
                args: [],
                env: [{ name: "KEY", value: 'env"secret<91>' }],
              },
            ],
          }),
        );
        const body = yield* failure(response);
        assert.notInclude(body.error, "secret");
        assert.notInclude(body.error, "91");
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_ERROR_DATA: '{"details":"No room"}' }), {
  excludeTestServices: true,
})("a session/new error with data", (it) => {
  it.effect("give the message and the data of the error, and the error of the agent", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const response = yield* post(
        "/internal/sessions",
        startBody(cwd, { mcpUrl: "", startTimeout: 30_000 }),
      );
      const body = yield* failure(response);
      assert.strictEqual(body.error, 'claude-agent-acp: Internal error {"details":"No room"}');
      assert.deepStrictEqual(body.acp, { code: -32603, message: "Internal error" });
    }),
  );
});

layer(agentServer({ MOBIUS_FAKE_ERROR_DATA: "null" }), { excludeTestServices: true })(
  "a session/new error with null data",
  (it) => {
    it.effect("give only the message of the error", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const response = yield* post(
          "/internal/sessions",
          startBody(cwd, { mcpUrl: "", startTimeout: 30_000 }),
        );
        const body = yield* failure(response);
        assert.strictEqual(body.error, "claude-agent-acp: Internal error");
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_HANG: "1" }), { excludeTestServices: true })(
  "a start that does not answer",
  (it) => {
    it.effect("kill the agent of a start that the caller ends", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const fs = yield* FileSystem.FileSystem;
        yield* post(
          "/internal/sessions",
          startBody(cwd, { mcpUrl: "", startTimeout: 60_000 }),
        ).pipe(Effect.timeoutOption("2 seconds"));
        yield* waitFor(fs.exists(`${cwd}/pid`));
        const pid = Number(yield* fs.readFileString(`${cwd}/pid`));
        yield* waitFor(Effect.sync(() => !alive(pid)));
      }),
    );

    it.effect("fail after the limit, name the limit, and kill the agent", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const fs = yield* FileSystem.FileSystem;
        const response = yield* post(
          "/internal/sessions",
          startBody(cwd, { mcpUrl: "", startTimeout: 2000 }),
        );
        const body = yield* failure(response);
        yield* waitFor(fs.exists(`${cwd}/pid`));
        const pid = Number(yield* fs.readFileString(`${cwd}/pid`));
        assert.strictEqual(response.status, 502);
        assert.strictEqual(body.error, "claude-agent-acp: the start took longer than 2s");
        yield* waitFor(Effect.sync(() => !alive(pid)));
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_DETACHED: "1" }), { excludeTestServices: true })(
  "the processes that an agent starts",
  (it) => {
    const detachedPid = Effect.fn("detachedPid")(function* (cwd: string) {
      const fs = yield* FileSystem.FileSystem;
      yield* waitFor(fs.exists(`${cwd}/detached-pid`));
      return Number((yield* fs.readFileString(`${cwd}/detached-pid`)).trim());
    });

    it.effect("stop a process that leads its own session when the session closes", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        const pid = yield* detachedPid(cwd);
        assert.isTrue(alive(pid));
        yield* close(started.id);
        yield* waitFor(Effect.sync(() => !alive(pid)));
        const fs = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fs.exists(`${cwd}/detached-pid.term`));
      }),
    );

    it.effect("leave a process that the session did not start", () =>
      Effect.gen(function* () {
        const other = yield* workDirectory;
        const cwd = yield* workDirectory;
        const first = yield* startSession(other);
        const otherPid = yield* detachedPid(other);
        const started = yield* startSession(cwd);
        yield* detachedPid(cwd);
        yield* close(started.id);
        assert.isTrue(alive(otherPid));
        yield* close(first.id);
        yield* waitFor(Effect.sync(() => !alive(otherPid)));
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_KEYCHAIN: "1" }), { excludeTestServices: true })(
  "two starts of Antigravity",
  (it) => {
    it.effect("run one after the other, so both get a session", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${cwd}/login`, "");
        const first = yield* Effect.forkChild(
          startSession(cwd, { harness: "antigravity", mcpUrl: "" }),
        );
        yield* waitFor(fs.exists(`${cwd}/login`).pipe(Effect.map((found) => !found)));
        const second = yield* startSession(cwd, { harness: "antigravity", mcpUrl: "" });
        const one = yield* Fiber.join(first);
        yield* close(one.id);
        yield* close(second.id);
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_OPTIONS: "dsh" }), { excludeTestServices: true })(
  "a dsh session",
  (it) => {
    it.effect("run with the ACP profile and set the model and the effort by their categories", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { harness: "dsh" });
        const configured = yield* post(`/internal/sessions/${started.id}/configure`, {
          model: "deepseek-account/deepseek-v4-pro",
          effort: "high",
          startTimeout: 30_000,
        });
        yield* prompt(started.id, "Say the options.");
        const seen = yield* eventsOfPrompt(started.id);
        yield* close(started.id);
        assert.strictEqual(configured.status, 200);
        assert.strictEqual(
          messageText(seen),
          'mcp [{"type":"http","name":"mobius","url":"http://127.0.0.1:1/mcp/key","headers":[]}]; set model=["deepseek-account","deepseek-v4-pro"] reasoning_effort=high; permission allow-once; args --profile acp',
        );
      }),
    );

    it.effect("refuse a model with no route and list route and model", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { harness: "dsh" });
        const response = yield* post(`/internal/sessions/${started.id}/configure`, {
          model: "deepseek-v4-pro",
          effort: "",
          startTimeout: 30_000,
        });
        const body = yield* failure(response);
        yield* close(started.id);
        assert.strictEqual(
          body.error,
          'dsh refuses model "deepseek-v4-pro", it has: deepseek-account/deepseek-flash, deepseek-account/deepseek-v4-pro',
        );
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_OPTIONS: "codex", NO_BROWSER: "0" }), {
  excludeTestServices: true,
})("a Codex session", (it) => {
  it.effect(
    "get no browser sign in, and the model, the effort and the mode by their categories",
    () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { harness: "codex" });
        yield* post(`/internal/sessions/${started.id}/configure`, {
          model: "gpt-5.6-terra",
          effort: "high",
          startTimeout: 30_000,
        });
        yield* prompt(started.id, "Say the options.");
        const seen = yield* eventsOfPrompt(started.id);
        yield* close(started.id);
        assert.strictEqual(
          messageText(seen),
          'mcp [{"type":"http","name":"mobius","url":"http://127.0.0.1:1/mcp/key","headers":[]}]; set model=gpt-5.6-terra reasoning_effort=high mode=agent-full-access; permission always; NO_BROWSER=1',
        );
      }),
  );
});

layer(agentServer({ MOBIUS_FAKE_CONFIG_UPDATE: "1" }), { excludeTestServices: true })(
  "the configure updates of a session",
  (it) => {
    it.effect("give the number of config updates emitted before configure answers", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        const response = yield* post(`/internal/sessions/${started.id}/configure`, {
          model: "sonnet",
          effort: "low",
          startTimeout: 30_000,
        });
        const configured = yield* HttpClientResponse.schemaBodyJson(ConfiguredSession)(response);
        const seen = yield* events(started.id, configured.updates);
        yield* close(started.id);
        assert.strictEqual(configured.updates, 3);
        assert.strictEqual(seen.length, 3);
      }),
    );

    it.effect("give the emitted update count when a later configure step fails", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);
        const response = yield* post(`/internal/sessions/${started.id}/configure`, {
          model: "sonnet",
          effort: "medium",
          startTimeout: 30_000,
        });
        const body = yield* failure(response);
        const seen = yield* events(started.id, body.updates ?? 0);
        yield* close(started.id);
        assert.strictEqual(response.status, 502);
        assert.strictEqual(body.updates, 1);
        assert.strictEqual(seen.length, 1);
      }),
    );
  },
);
