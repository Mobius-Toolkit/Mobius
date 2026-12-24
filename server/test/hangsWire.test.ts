import { assert, layer } from "@effect/vitest";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import { PromptedSession } from "../src/api/Sessions.ts";
import { TestServer } from "./testServer.ts";
import { agentServer, post, startSession, workDirectory } from "./sessionKit.ts";

const watch = {
  session: 7,
  retries: 0,
  hangTimeout: 300,
  backgroundTimeout: 60_000,
  startTimeout: 30_000,
  checkText: "Tell Mobius your state.",
  checkNote: "Mobius asks the agent for its state.",
  openCallNote: "A tool call is open.",
};

const promptWatched = Effect.fn("promptWatched")(function* (id: string) {
  const response = yield* post(`/internal/sessions/${id}/prompt`, {
    text: "Work.",
    images: [],
    watch,
  });
  return yield* HttpClientResponse.schemaBodyJson(PromptedSession)(response);
});

const exists = Effect.fn("exists")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(file);
});

const waitFor = Effect.fn("waitFor")(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  return yield* condition.pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), while: (done) => !done }),
    Effect.timeout("10 seconds"),
  );
});

// The suites wait for a real process, so they run with the real clock.
layer(agentServer({ MOBIUS_FAKE_PROMPT_HANG: "1" }), { excludeTestServices: true })(
  "the watch of the hang of a prompt of an agent with no steering",
  (it) => {
    it.effect("cancels the turn with no activity and answers that the prompt hung", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd);

        const result = yield* promptWatched(started.id);

        assert.isTrue(result.hung);
        assert.strictEqual(result.stopReason, "");
        yield* waitFor(exists(`${cwd}/cancel`));
        const server = yield* TestServer;
        assert.deepStrictEqual(server.go.hangRows, []);
      }),
    );
  },
);

layer(agentServer({ MOBIUS_FAKE_PROMPT_HANG: "1", MOBIUS_FAKE_STEERING: "injected" }), {
  excludeTestServices: true,
})("the watch of the hang of a prompt of an agent with steering", (it) => {
  it.effect("asks the agent for its state first, and cancels when it has no activity after", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd);

      const result = yield* promptWatched(started.id);

      assert.isTrue(result.hung);
      const server = yield* TestServer;
      assert.deepStrictEqual(server.go.hangRows, [
        {
          session: "7",
          kind: "check",
          note: "Mobius asks the agent for its state.",
          text: "Tell Mobius your state.",
        },
      ]);
      const fs = yield* FileSystem.FileSystem;
      assert.deepStrictEqual(
        yield* fs
          .readFileString(`${cwd}/steering.json`)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json)))),
        {
          sessionId: started.id,
          prompt: [{ type: "text", text: "Tell Mobius your state." }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        },
      );
    }),
  );
});
