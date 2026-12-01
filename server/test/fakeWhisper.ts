import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

// The program whisper-server of the tests. It serves GET /health and POST /inference.
//
// The first argument is the path of the whisper-server file, and the others are the arguments of whisper-server.
// The program writes one line with its arguments to the file program+".starts" at each start. It appends one line with
// the form field language of each /inference request to the file program+".languages".
// While the file program+".loading" exists, /health answers 503. /inference answers the number of bytes of the WAV
// file as the text " <n> bytes\n", and answers 400 for a file that does not start with "RIFF". With the form field
// response_format=verbose_json, it also gives one segment with this text, from 0 to the length of the audio in seconds
// (16 kHz, mono, 16-bit samples after a header of 44 bytes).
//
// While the file program+".text" exists, /inference answers its full content as the text in place of the byte count.
// With verbose_json, it gives one segment for each line of the content. The segments share the length of the audio in
// equal parts.

class InferenceError extends Schema.TaggedError<InferenceError>()("InferenceError", {
  cause: Schema.Defect(),
}) {}

const isFile = Schema.is(Schema.File);

const [program = "", ...args] = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1] ?? "";

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.writeFileString(`${program}.starts`, `${args.join(" ")}\n`, { flag: "a" });

  const health = Effect.gen(function* () {
    const loading = yield* fs.exists(`${program}.loading`);
    return HttpServerResponse.empty({ status: loading ? 503 : 200 });
  });

  const inference = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const web = yield* HttpServerRequest.toWeb(request);
    const form = yield* Effect.tryPromise({
      try: () => web.formData(),
      catch: (cause) => new InferenceError({ cause }),
    });
    const file = form.get("file");
    const language = form.get("language");
    if (!isFile(file)) {
      return HttpServerResponse.text("file is missing", { status: 400 });
    }
    const wav = new Uint8Array(
      yield* Effect.tryPromise({
        try: () => file.arrayBuffer(),
        catch: (cause) => new InferenceError({ cause }),
      }),
    );
    yield* fs.writeFileString(
      `${program}.languages`,
      `${Predicate.isString(language) ? language : ""}\n`,
      {
        flag: "a",
      },
    );
    if (new TextDecoder().decode(wav.slice(0, 4)) !== "RIFF") {
      return yield* HttpServerResponse.json(
        { error: "failed to read audio data" },
        { status: 400 },
      );
    }
    const custom = (yield* fs.exists(`${program}.text`))
      ? yield* fs.readFileString(`${program}.text`)
      : undefined;
    const text = custom ?? ` ${wav.length} bytes\n`;
    const lines = custom === undefined ? [text] : custom.replace(/\n$/, "").split("\n");
    if (form.get("response_format") !== "verbose_json") {
      return yield* HttpServerResponse.json({ text });
    }
    const length = (wav.length - 44) / 32000;
    return yield* HttpServerResponse.json({
      text,
      segments: lines.map((line, index) => ({
        start: (length * index) / lines.length,
        end: (length * (index + 1)) / lines.length,
        text: line,
      })),
    });
  }).pipe(
    Effect.catchTag("InferenceError", () =>
      Effect.succeed(HttpServerResponse.text("bad form", { status: 400 })),
    ),
  );

  const routes = Layer.mergeAll(
    HttpRouter.add("GET", "/health", health),
    HttpRouter.add("POST", "/inference", inference),
  );

  return yield* Layer.launch(
    HttpRouter.serve(routes).pipe(
      Layer.provide(
        BunHttpServer.layer({ hostname: option("--host"), port: Number(option("--port")) }),
      ),
    ),
  );
}).pipe(Effect.provide(BunServices.layer));

BunRuntime.runMain(main);
