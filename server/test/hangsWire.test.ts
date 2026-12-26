import { assert, layer } from "@effect/vitest";
import { Effect, FileSystem, Schedule, Schema } from "effect";
import { agentServer, prompt, startSession, transcriptRows, workDirectory } from "./sessionKit.ts";

const bounds = {
  hangTimeout: 300,
  backgroundTimeout: 60_000,
  absorbTimeout: 30_000,
  startTimeout: 30_000,
  maxRetries: 0,
};

const texts = {
  retry: "Tell Mobius your state.",
  hangFor: "300ms",
  backgroundFor: "1m0s",
  absorbFor: "30s",
};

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
        const started = yield* startSession(cwd, { session: 7 });

        const result = yield* prompt(started.id, "Work.", { limits: bounds, texts });

        assert.strictEqual(result.outcome, "hung");
        yield* waitFor(exists(`${cwd}/cancel`));
        assert.deepStrictEqual(yield* transcriptRows(7), [
          { kind: "prompt", json: '{"text":"Work."}' },
          {
            kind: "check",
            json: '{"text":"The agent had no activity for 300ms after 0 retries. Mobius stops the session."}',
          },
        ]);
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
      const started = yield* startSession(cwd, { session: 7 });

      const result = yield* prompt(started.id, "Work.", { limits: bounds, texts });

      assert.strictEqual(result.outcome, "hung");
      const rows = yield* transcriptRows(7);
      assert.deepStrictEqual(rows.slice(0, 3), [
        { kind: "prompt", json: '{"text":"Work."}' },
        {
          kind: "check",
          json: '{"text":"The agent had no activity for 300ms. Mobius asks the agent for its state and does not stop the turn."}',
        },
        { kind: "prompt", json: '{"check":true,"text":"Tell Mobius your state."}' },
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

layer(agentServer({ MOBIUS_FAKE_PROMPT_HANG: "1" }), { excludeTestServices: true })(
  "the retries of a hung prompt",
  (it) => {
    it.effect("sends the retry prompt after each hang, and stops after the last retry", () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { session: 7 });

        const result = yield* prompt(started.id, "Work.", {
          limits: { ...bounds, maxRetries: 1 },
          texts,
        });

        assert.strictEqual(result.outcome, "hung");
        assert.deepStrictEqual(yield* transcriptRows(7), [
          { kind: "prompt", json: '{"text":"Work."}' },
          {
            kind: "check",
            json: '{"text":"The agent had no activity for 300ms. Mobius stopped the turn and sends retry 1 of 1."}',
          },
          { kind: "prompt", json: '{"text":"Tell Mobius your state."}' },
          {
            kind: "check",
            json: '{"text":"The agent had no activity for 300ms after 1 retries. Mobius stops the session."}',
          },
        ]);
      }),
    );
  },
);
