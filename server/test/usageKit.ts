import { Database } from "bun:sqlite";
import { Effect, FileSystem, Path } from "effect";

const varint = (value: number) => {
  const bytes: Array<number> = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return bytes;
};

const field = (num: number, type: number, payload: ReadonlyArray<number>) => [
  ...varint(num * 8 + type),
  ...payload,
];

const lengthDelimited = (num: number, payload: ReadonlyArray<number>) =>
  field(num, 2, [...varint(payload.length), ...payload]);

// The protobuf metadata of one gen_metadata row: field 1.4 has the tokens and field 1.21 has the model.
export const metadata = (
  tokens: { input: number; output: number; cacheRead: number } | null,
  model: string,
) =>
  new Uint8Array(
    lengthDelimited(1, [
      ...(tokens === null
        ? []
        : lengthDelimited(4, [
            ...field(2, 0, varint(tokens.input)),
            ...field(3, 0, varint(tokens.output)),
            ...field(5, 0, varint(tokens.cacheRead)),
          ])),
      ...(model === "" ? [] : lengthDelimited(21, [...new TextEncoder().encode(model)])),
    ]),
  );

export const writeConversation = Effect.fn("usageKit.writeConversation")(function* (
  home: string,
  session: string,
  rows: ReadonlyArray<readonly [number, Uint8Array]>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(home, ".gemini", "antigravity-acp", "conversations");
  yield* fs.makeDirectory(directory, { recursive: true });
  const database = new Database(path.join(directory, `${session}.db`));
  database.run("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  for (const [idx, data] of rows) {
    database.run("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", [idx, data]);
  }
  database.close();
});

export const dshMessage = (
  provider: string,
  model: string,
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null,
) =>
  JSON.stringify({
    type: "assistant/message",
    data: {
      message: { source: { provider, model } },
      ...(tokens === null
        ? {}
        : {
            usage: {
              inputTokens: tokens.input,
              outputTokens: tokens.output,
              cacheReadTokens: tokens.cacheRead,
              cacheWriteTokens: tokens.cacheWrite,
            },
          }),
    },
  });

export const writeDshLog = Effect.fn("usageKit.writeDshLog")(function* (
  file: string,
  lines: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFile(
    file,
    Bun.zstdCompressSync(new TextEncoder().encode(lines.join("\n") + "\n")),
  );
});
