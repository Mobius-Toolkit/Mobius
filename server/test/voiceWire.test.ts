import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient, SqlSchema } from "effect/sql";
import { Conversion, LiveText, Recording, VoiceLanguage } from "../src/api/Voice.ts";
import { NotYet, retryNotYet, timeout, voiceServices, waitUntil } from "./voiceKit.ts";
import { makeTestServer, TestServer } from "./testServer.ts";
import { answers } from "./voiceKit.ts";

type Server = Effect.Success<ReturnType<typeof makeTestServer>>;

const ErrorBody = Schema.Struct({ error: Schema.String });

const readyServer = Effect.fn("readyServer")(function* (whisper: boolean) {
  const server = yield* makeTestServer({ whisper });
  if (whisper) {
    yield* waitUntil(
      Effect.all([answers(server.whisper.address), answers(server.whisper.draftAddress)]).pipe(
        Effect.map((all) => all.every(Boolean)),
      ),
    );
  }
  return server;
});

const WhisperServer = Layer.effect(TestServer, readyServer(true)).pipe(
  Layer.provideMerge(voiceServices),
);

const body = (size: number) => new Uint8Array(size);

const riff = (size: number) => {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("RIFF"));
  return bytes;
};

const transcribe = (server: Server, audio: Uint8Array) =>
  server.client.execute(
    HttpClientRequest.post("/api/voice/transcriptions").pipe(
      HttpClientRequest.bodyUint8Array(audio, "audio/wav"),
    ),
  );

const post = (server: Server, path: string, payload: Uint8Array = body(0)) =>
  server.client.execute(
    HttpClientRequest.post(path).pipe(
      HttpClientRequest.bodyUint8Array(payload, "application/octet-stream"),
    ),
  );

const conversionOf = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Conversion }))(response).pipe(
    Effect.map((parsed) => parsed.data),
  );

const finished = (server: Server, id: string) =>
  server.client.get(`/api/voice/conversions/${id}`).pipe(
    Effect.flatMap(conversionOf),
    Effect.flatMap((conversion) =>
      conversion.state === "converting"
        ? Effect.fail(new NotYet({ seen: JSON.stringify(conversion) }))
        : Effect.succeed(conversion),
    ),
    retryNotYet,
  );

const createRecording = (server: Server) =>
  post(server, "/api/voice/recordings").pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Recording }))),
    Effect.map((parsed) => parsed.data.id),
  );

const chunk = (server: Server, id: string, sequence: number, payload: Uint8Array) =>
  post(server, `/api/voice/recordings/${id}/chunks?sequence=${sequence}`, payload);

const finish = (server: Server, id: string) =>
  post(server, `/api/voice/recordings/${id}/finish`).pipe(Effect.flatMap(conversionOf));

const errorOf = (response: HttpClientResponse.HttpClientResponse) =>
  HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(Effect.map((parsed) => parsed.error));

const languageOf = (server: Server) =>
  server.client.get("/api/voice/language").pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ data: VoiceLanguage }))),
    Effect.map((parsed) => parsed.data),
  );

const setLanguage = (server: Server, language: string) =>
  server.client.execute(
    HttpClientRequest.put("/api/voice/language").pipe(
      HttpClientRequest.bodyJsonUnsafe({ language }),
    ),
  );

const lines = Effect.fn("lines")(function* (server: Server, extension: string) {
  const fs = yield* FileSystem.FileSystem;
  const content = yield* fs.readFileString((server.whisper.program ?? "") + extension);
  return content.split("\n").filter((line) => line !== "");
});

const record = Effect.fn("record")(function* (server: Server) {
  const id = yield* createRecording(server);
  assert.strictEqual((yield* chunk(server, id, 0, riff(64004))).status, 200);
  yield* finished(server, (yield* finish(server, id)).id);
});

layer(WhisperServer, { excludeTestServices: true })(
  "the voice routes of the Bun process",
  (suite) => {
    suite.effect(
      "transcribe answers at once with a conversion that gives the text",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;

          const response = yield* transcribe(server, riff(4));
          const started = yield* conversionOf(response);
          const done = yield* finished(server, started.id);

          assert.strictEqual(response.status, 200);
          assert.strictEqual(started.id.length, 32);
          assert.strictEqual(started.state, "converting");
          assert.deepStrictEqual(done, {
            id: started.id,
            state: "done",
            text: "4 bytes",
            error: "",
          });
        }),
      timeout,
    );

    suite.effect(
      "transcribe answers while the converter works",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const fs = yield* FileSystem.FileSystem;
          const loading = (server.whisper.program ?? "") + ".loading";
          yield* fs.writeFileString(loading, "");

          const started = yield* transcribe(server, riff(4)).pipe(Effect.flatMap(conversionOf));
          const response = yield* server.client.get(`/api/voice/conversions/${started.id}`);
          const converting = yield* conversionOf(response);
          yield* fs.remove(loading);
          const done = yield* finished(server, started.id);

          assert.deepStrictEqual(converting, {
            id: started.id,
            state: "converting",
            text: "",
            error: "",
          });
          assert.strictEqual(done.state, "done");
        }),
      timeout,
    );

    suite.effect("an unknown conversion gives 404", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;

        const response = yield* server.client.get("/api/voice/conversions/unknown");

        assert.strictEqual(response.status, 404);
        assert.strictEqual(yield* errorOf(response), "unknown recording");
      }),
    );

    suite.effect(
      "transcribe refuses a body above 20 MiB before it reads the body and accepts a body of 20 MiB",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const before = (yield* lines(server, ".languages").pipe(Effect.orElseSucceed(() => [])))
            .length;

          const refused = yield* transcribe(server, riff(20 * 1024 * 1024 + 1));
          const accepted = yield* transcribe(server, riff(20 * 1024 * 1024));

          assert.strictEqual(refused.status, 400);
          assert.strictEqual(yield* errorOf(refused), "http: request body too large");
          assert.strictEqual(accepted.status, 200);
          yield* finished(server, (yield* conversionOf(accepted)).id);
          assert.strictEqual((yield* lines(server, ".languages")).length, before + 1);
        }),
      timeout,
    );

    suite.effect(
      "a chunk gives the live text and finish gives the text of the recording",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const id = yield* createRecording(server);

          const response = yield* chunk(server, id, 0, riff(64004));
          const live = yield* HttpClientResponse.schemaBodyJson(Schema.Struct({ data: LiveText }))(
            response,
          );
          const finishResponse = yield* post(server, `/api/voice/recordings/${id}/finish`);
          const finishing = yield* conversionOf(finishResponse);
          const done = yield* finished(server, finishing.id);
          const second = yield* post(server, `/api/voice/recordings/${id}/finish`);

          assert.strictEqual(response.status, 200);
          assert.deepStrictEqual(live.data, { committed: "", draft: "64048 bytes" });
          assert.strictEqual(finishResponse.status, 200);
          assert.strictEqual(finishing.state, "converting");
          assert.strictEqual(finishing.id.length, 32);
          assert.deepStrictEqual(done, {
            id: finishing.id,
            state: "done",
            text: "64048 bytes",
            error: "",
          });
          assert.strictEqual(second.status, 404);
        }),
      timeout,
    );

    suite.effect("an unknown recording gives 404 and a wrong sequence gives 409", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const id = yield* createRecording(server);

        const unknownChunk = yield* chunk(server, "unknown", 0, riff(4));
        const unknownFinish = yield* post(server, "/api/voice/recordings/unknown/finish");
        const wrong = yield* chunk(server, id, 1, riff(4));

        assert.deepStrictEqual(
          [unknownChunk.status, unknownFinish.status, wrong.status],
          [404, 404, 409],
        );
        assert.strictEqual(yield* errorOf(wrong), "the chunk is not the next one");
      }),
    );

    suite.effect(
      "a chunk refuses a body above 1 MiB and accepts a body of 1 MiB",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const id = yield* createRecording(server);

          const tooLarge = yield* chunk(server, id, 0, riff(1024 * 1024 + 1));
          const accepted = yield* chunk(server, id, 0, riff(1024 * 1024));

          assert.strictEqual(tooLarge.status, 400);
          assert.strictEqual(yield* errorOf(tooLarge), "http: request body too large");
          assert.strictEqual(accepted.status, 200);
        }),
      timeout,
    );

    suite.effect("a chunk with no sequence is a bad request", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const id = yield* createRecording(server);

        const response = yield* post(server, `/api/voice/recordings/${id}/chunks`, riff(4));

        assert.strictEqual(response.status, 400);
      }),
    );
  },
);

describe("the voice routes of a server with no whisper-server", () => {
  it.live(
    "a chunk gives 503 and the reason while the draft converter is not installed",
    () =>
      Effect.gen(function* () {
        const server = yield* readyServer(false);
        const id = yield* createRecording(server);

        const response = yield* chunk(server, id, 0, riff(4));

        assert.strictEqual(response.status, 503);
        assert.strictEqual(
          yield* errorOf(response),
          "Install whisper.cpp: brew install whisper-cpp",
        );
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "a conversion fails with the reason",
    () =>
      Effect.gen(function* () {
        const server = yield* readyServer(false);

        const started = yield* transcribe(server, riff(4)).pipe(Effect.flatMap(conversionOf));
        const done = yield* finished(server, started.id);

        assert.deepStrictEqual(done, {
          id: started.id,
          state: "failed",
          text: "",
          error: "Install whisper.cpp: brew install whisper-cpp",
        });
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});

const withServer = <A, E, R>(test: (server: Server) => Effect.Effect<A, E, R>) =>
  readyServer(true).pipe(Effect.flatMap(test), Effect.provide(voiceServices));

describe("the voice language", () => {
  it.live(
    "is English and each request sends it",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          const language = yield* languageOf(server);
          yield* record(server);
          const started = yield* transcribe(server, riff(4)).pipe(Effect.flatMap(conversionOf));
          yield* finished(server, started.id);

          assert.strictEqual(language.language, "en");
          assert.deepStrictEqual(language.languages[0], {
            code: "auto",
            name: "Detect automatically",
          });
          assert.deepStrictEqual(yield* lines(server, ".languages"), ["en", "en", "en"]);
        }),
      ),
    timeout,
  );

  it.live(
    "gives the languages sorted by name after auto",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          const { languages } = yield* languageOf(server);

          assert.strictEqual(languages.length, 101);
          assert.deepStrictEqual(languages[1], { code: "af", name: "Afrikaans" });
          assert.deepStrictEqual(languages[100], { code: "yo", name: "Yoruba" });
        }),
      ),
    timeout,
  );

  it.live(
    "gives a new recording and a transcription the new language with no new start",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          const startsBefore = yield* lines(server, ".starts");

          const response = yield* setLanguage(server, "de");
          yield* record(server);
          const started = yield* transcribe(server, riff(4)).pipe(Effect.flatMap(conversionOf));
          yield* finished(server, started.id);

          assert.strictEqual(response.status, 200);
          const text = yield* response.text;
          assert.isTrue(
            text.startsWith('{"data":{"language":"de","languages":[{"code":"auto"'),
            text,
          );
          assert.deepStrictEqual(yield* lines(server, ".languages"), ["de", "de", "de"]);
          assert.deepStrictEqual(yield* lines(server, ".starts"), startsBefore);
        }),
      ),
    timeout,
  );

  it.live(
    "stays the language of a recording that started before the change",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          const id = yield* createRecording(server);

          yield* setLanguage(server, "de");
          assert.strictEqual((yield* chunk(server, id, 0, riff(64004))).status, 200);
          yield* finished(server, (yield* finish(server, id)).id);

          assert.deepStrictEqual(yield* lines(server, ".languages"), ["en", "en"]);
          assert.strictEqual((yield* languageOf(server)).language, "de");
        }),
      ),
    timeout,
  );

  it.live(
    "sends auto, and an unknown code gives 422 and changes nothing",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          const auto = yield* setLanguage(server, "auto");
          yield* record(server);
          const unknown = yield* setLanguage(server, "xx");

          assert.strictEqual(auto.status, 200);
          assert.strictEqual(unknown.status, 422);
          assert.strictEqual(yield* errorOf(unknown), "The language xx does not exist.");
          assert.deepStrictEqual(yield* lines(server, ".languages"), ["auto", "auto"]);
          assert.strictEqual((yield* languageOf(server)).language, "auto");
          const rows = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* SqlSchema.findAll({
              Request: Schema.Void,
              Result: Schema.Struct({ language: Schema.String }),
              execute: () => sql`SELECT language FROM voice_language WHERE language = 'xx'`,
            })();
          }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
          assert.deepStrictEqual(rows, []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 500 and keeps the language when the database refuses the write",
    () =>
      withServer((server) =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP TABLE voice_language`;
          }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));

          const refused = yield* setLanguage(server, "de");

          assert.strictEqual(refused.status, 500);
          const failure = yield* HttpClientResponse.schemaBodyJson(
            Schema.Struct({ _tag: Schema.String }),
          )(refused);
          assert.strictEqual(failure._tag, "DatabaseError");
          assert.strictEqual((yield* languageOf(server)).language, "en");
        }),
      ),
    timeout,
  );
});
