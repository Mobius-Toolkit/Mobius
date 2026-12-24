import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Config, Effect, Path, Schema } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { SqlSchema } from "effect/sql";

export class AntigravityError extends Schema.TaggedError<AntigravityError>()("AntigravityError", {
  cause: Schema.Defect(),
}) {}

export interface AntigravityUsage {
  readonly highestIdx: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly model: string;
  readonly tokens: boolean;
}

interface Row {
  input: number;
  output: number;
  cacheRead: number;
  model: string | undefined;
  hasUsage: boolean;
}

interface Field {
  readonly num: number;
  readonly type: number;
  readonly varint: bigint;
  readonly bytes: Uint8Array;
}

const maxInt64 = 2n ** 63n - 1n;

const GenMetadata = Schema.Struct({ idx: Schema.Int, data: Schema.Uint8Array });

const varint = (bytes: Uint8Array, start: number) => {
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    const byte = bytes[start + i];
    if (byte === undefined) {
      return undefined;
    }
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
    if (byte < 0x80) {
      return { value, end: start + i + 1 };
    }
  }
  return undefined;
};

// It reads the fields of one protobuf message. The groups of the old wire format are not supported.
const fields = (bytes: Uint8Array) => {
  const found: Array<Field> = [];
  let position = 0;
  while (position < bytes.length) {
    const tag = varint(bytes, position);
    if (tag === undefined || tag.value >> 3n < 1n) {
      return undefined;
    }
    position = tag.end;
    const num = Number(tag.value >> 3n);
    const type = Number(tag.value & 7n);
    let value = 0n;
    let payload: Uint8Array = new Uint8Array();
    if (type === 0) {
      const read = varint(bytes, position);
      if (read === undefined) {
        return undefined;
      }
      value = read.value;
      position = read.end;
    } else if (type === 1 || type === 5) {
      const size = type === 1 ? 8 : 4;
      if (position + size > bytes.length) {
        return undefined;
      }
      position += size;
    } else if (type === 2) {
      const length = varint(bytes, position);
      if (length === undefined || length.end + Number(length.value) > bytes.length) {
        return undefined;
      }
      payload = bytes.subarray(length.end, length.end + Number(length.value));
      position = length.end + Number(length.value);
    } else {
      return undefined;
    }
    found.push({ num, type, varint: value, bytes: payload });
  }
  return found;
};

const parseUsage = (bytes: Uint8Array, row: Row) => {
  const usage = fields(bytes);
  if (usage === undefined) {
    return false;
  }
  for (const field of usage) {
    const key = { 2: "input", 3: "output", 5: "cacheRead" }[field.num];
    if (key === "input" || key === "output" || key === "cacheRead") {
      if (field.type !== 0 || field.varint > maxInt64) {
        return false;
      }
      row[key] = Number(field.varint);
    }
  }
  return true;
};

// Field 1.4 holds the tokens of a model call, and field 1.21 holds the reported model.
export const parseMetadata = (bytes: Uint8Array) => {
  const row: Row = { input: 0, output: 0, cacheRead: 0, model: undefined, hasUsage: false };
  const top = fields(bytes);
  if (top === undefined) {
    return undefined;
  }
  for (const field of top.filter((item) => item.num === 1 && item.type === 2)) {
    const inner = fields(field.bytes);
    if (inner === undefined) {
      return undefined;
    }
    for (const item of inner) {
      if (item.num === 4 && item.type === 2) {
        row.hasUsage = true;
        if (!parseUsage(item.bytes, row)) {
          return undefined;
        }
      } else if (item.num === 21 && item.type === 2) {
        row.model = new TextDecoder().decode(item.bytes);
      }
    }
  }
  return row;
};

// ~/.gemini/antigravity-acp
export const directory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const user = yield* Config.String("HOME").pipe(Config.withDefault(""));
  return user === "" ? "" : path.join(user, ".gemini", "antigravity-acp");
});

// It reads the rows of gen_metadata of the Antigravity conversation database after the highest counted idx, in idx order.
// It gives the sums of the tokens of these rows and the reported model of the last one. A row that it cannot parse gives
// the usage with no tokens.
export const readUsage = Effect.fn("Antigravity.readUsage")(
  function* (dir: string, session: string, highestIdx: number) {
    const path = yield* Path.Path;
    const client = yield* SqliteClient.make({
      filename: path.join(dir, "conversations", `${session}.db`),
      readonly: true,
    });
    const rows = yield* SqlSchema.findAll({
      Request: Schema.Int,
      Result: GenMetadata,
      execute: (after) =>
        client`SELECT idx, data FROM gen_metadata WHERE idx > ${after} ORDER BY idx`,
    })(highestIdx).pipe(Effect.mapError((cause) => new AntigravityError({ cause })));
    let usage: AntigravityUsage = {
      highestIdx,
      input: 0,
      output: 0,
      cacheRead: 0,
      model: "",
      tokens: false,
    };
    let lastModel = "";
    let broken = false;
    for (const { idx, data } of rows) {
      usage = { ...usage, highestIdx: idx };
      const row = parseMetadata(data);
      if (row === undefined) {
        broken = true;
        continue;
      }
      if (row.hasUsage) {
        usage = {
          ...usage,
          input: usage.input + row.input,
          output: usage.output + row.output,
          cacheRead: usage.cacheRead + row.cacheRead,
          tokens: true,
        };
      }
      if (row.model !== undefined && row.model !== "") {
        lastModel = row.model;
      }
    }
    if (broken) {
      return { ...usage, input: 0, output: 0, cacheRead: 0, tokens: false };
    }
    return usage.tokens ? { ...usage, model: lastModel } : usage;
  },
  Effect.scoped,
  Effect.provide(Reactivity.layer),
);
