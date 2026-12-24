import { Config, Effect, FileSystem, Path, Schema } from "effect";

const sessionVersion = 4;

export class DshLogError extends Schema.TaggedError<DshLogError>()("DshLogError", {
  cause: Schema.Defect(),
}) {}

export interface DshUsage {
  readonly records: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly model: string;
  readonly tokens: boolean;
}

const Header = Schema.Struct({ version: Schema.Int });

const Record = Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.Json) });

const count = Schema.optional(Schema.NullOr(Schema.Int));

const Data = Schema.Struct({
  message: Schema.optional(
    Schema.Struct({
      source: Schema.optional(
        Schema.Struct({
          provider: Schema.optional(Schema.String),
          model: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        inputTokens: count,
        outputTokens: count,
        cacheReadTokens: count,
        cacheWriteTokens: count,
      }),
    ),
  ),
});

const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(Header));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Record));
const decodeData = Schema.decodeUnknownEffect(Data);

const pathChar = (code: number) =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0x2e ||
  code === 0x5f ||
  code === 0x2d;

const escaped = (code: number) => `~${code.toString(16).toUpperCase().padStart(4, "0")}`;

const units = (text: string) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));

// projectKey of the dsh package dsh-session-persistence-jsonl.
export const projectKey = (cwd: string) => {
  let key = "";
  let separator = false;
  for (const code of units(cwd)) {
    if (code === 0x2f || code === 0x5c || code === 0x3a) {
      if (!separator) {
        key += "-";
      }
      separator = true;
    } else if (code !== 0x7e && pathChar(code)) {
      key += String.fromCharCode(code);
      separator = false;
    } else {
      key += escaped(code);
      separator = false;
    }
  }
  const name = key.replace(/^-+/, "") || "root";
  return `--${name.slice(0, 251)}--`;
};

// encodeSegment of the dsh package dsh-session-persistence-jsonl.
export const encodeSegment = (session: string) => {
  if (session === ".") {
    return "~002E";
  }
  if (session === "..") {
    return "~002E~002E";
  }
  return units(session)
    .map((code) => (code !== 0x7e && pathChar(code) ? String.fromCharCode(code) : escaped(code)))
    .join("");
};

export const logPath = (cwd: string, session: string) =>
  `sessions/${projectKey(cwd)}/${encodeSegment(session)}/session.v4.jsonl.zstd`;

// DSH_HOME is read as dsh reads it.
export const home = Effect.gen(function* () {
  const path = yield* Path.Path;
  const configured = (yield* Config.String("DSH_HOME").pipe(Config.withDefault(""))).trim();
  const user = yield* Config.String("HOME").pipe(Config.withDefault(""));
  if (configured === "") {
    return user === "" ? "" : path.join(user, ".dsh");
  }
  if (configured === "~") {
    return user;
  }
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return user === "" ? configured : path.join(user, configured.slice(2));
  }
  return configured;
});

const decompress = (bytes: Uint8Array) =>
  Effect.try({
    try: () => Bun.zstdDecompressSync(bytes),
    catch: (cause) => new DshLogError({ cause }),
  });

// It reads the assistant/message records of the dsh session log of the ACP session after the first counted records. A log
// that it cannot read gives an error and no usage.
export const readUsage = Effect.fn("Dsh.readUsage")(function* (
  root: string,
  cwd: string,
  session: string,
  counted: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, logPath(cwd, session));
  const text = new TextDecoder().decode(yield* decompress(yield* fs.readFile(file)));
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const [first, ...rest] = lines;
  if (first === undefined) {
    return yield* new DshLogError({ cause: `the dsh session log of "${cwd}" has no header` });
  }
  const header = yield* decodeHeader(first);
  if (header.version !== sessionVersion) {
    return yield* new DshLogError({
      cause: `dsh session log version ${header.version}, want ${sessionVersion}`,
    });
  }
  let usage: DshUsage = {
    records: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: "",
    tokens: false,
  };
  for (const line of rest) {
    const record = yield* decodeRecord(line);
    if (record.type !== "assistant/message") {
      continue;
    }
    if (usage.records >= counted) {
      const data = yield* decodeData(record.data ?? {});
      const source = data.message?.source;
      const tokens = data.usage;
      usage = {
        ...usage,
        model:
          source?.provider && source.model ? `${source.provider}/${source.model}` : usage.model,
        input: usage.input + (tokens?.inputTokens ?? 0),
        output: usage.output + (tokens?.outputTokens ?? 0),
        cacheRead: usage.cacheRead + (tokens?.cacheReadTokens ?? 0),
        cacheWrite: usage.cacheWrite + (tokens?.cacheWriteTokens ?? 0),
        tokens: usage.tokens || (tokens !== undefined && tokens !== null),
      };
    }
    usage = { ...usage, records: usage.records + 1 };
  }
  return usage;
});
