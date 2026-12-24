import { BunServices } from "@effect/platform-bun";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Option, Path } from "effect";
import * as Antigravity from "../src/usage/Antigravity.ts";
import * as Dsh from "../src/usage/Dsh.ts";
import {
  claudeResult,
  claudeUpdate,
  codexModel,
  contextOf,
  costTotal,
  devinUpdate,
  emptyTurn,
  readUpdate,
} from "../src/usage/Harnesses.ts";
import { dshMessage, metadata, writeConversation, writeDshLog } from "./usageKit.ts";

const update = (value: Parameters<typeof readUpdate>[0]) => {
  const parsed = readUpdate(value);
  assert.isTrue(Option.isSome(parsed));
  return Option.getOrThrow(parsed);
};

describe("the usage read of the Harnesses", () => {
  it("reads the context, the cost in USD and the model of a usage_update", () => {
    const parsed = update({
      used: 5000,
      size: 200000,
      cost: { currency: "USD", amount: 1.5 },
      _meta: { "_claude/model": "claude-opus-5" },
    });
    assert.deepStrictEqual(contextOf(parsed), { used: 5000, size: 200000 });
    assert.strictEqual(costTotal(parsed), 1.5);
    const turn = emptyTurn("t");
    claudeUpdate(turn, parsed);
    assert.strictEqual(turn.model, "claude-opus-5");
  });

  it("ignores a cost in another currency and a context with a fraction", () => {
    const parsed = update({ used: 1.5, size: 2, cost: { currency: "EUR", amount: 3 } });
    assert.isUndefined(contextOf(parsed));
    assert.isUndefined(costTotal(parsed));
  });

  it("adds the tokens of each Devin model call and skips the copies of the subagent", () => {
    const turn = emptyTurn("t");
    devinUpdate(
      turn,
      update({ _meta: { "cognition.ai/inputTokens": 100, "cognition.ai/outputTokens": 5 } }),
    );
    devinUpdate(
      turn,
      update({
        _meta: {
          "cognition.ai/inputTokens": 100,
          "cognition.ai/outputTokens": 5,
          "cognition.ai/subagent_context": {},
        },
      }),
    );
    devinUpdate(
      turn,
      update({ _meta: { "cognition.ai/inputTokens": 20, "cognition.ai/cachedReadTokens": 7 } }),
    );
    assert.strictEqual(turn.input, 120);
    assert.strictEqual(turn.output, 5);
    assert.strictEqual(turn.cacheRead, 7);
    assert.isUndefined(turn.cacheWrite);
  });

  it("reads the tokens of the result and the model of the Codex quota", () => {
    const turn = emptyTurn("t");
    claudeResult(turn, {
      inputTokens: 18745,
      outputTokens: 257,
      cachedReadTokens: 33280,
      cachedWriteTokens: 0,
    });
    codexModel(turn, { quota: { model_usage: [{ model: "gpt-5.6-luna" }, { model: "other" }] } });
    assert.strictEqual(turn.input, 18745);
    assert.strictEqual(turn.output, 257);
    assert.strictEqual(turn.cacheRead, 33280);
    assert.strictEqual(turn.cacheWrite, 0);
    assert.strictEqual(turn.model, "gpt-5.6-luna");
  });

  it("keeps the tokens when the result has a field of another type", () => {
    const turn = emptyTurn("t");
    claudeResult(turn, { inputTokens: "many" });
    assert.isUndefined(turn.input);
  });
});

const home = Effect.fn("home")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "mobius-usage-" });
});

const readHome = (env: Record<string, string>) =>
  Dsh.home.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

describe("the dsh session log", () => {
  it("names the log of a project and of a session as dsh does", () => {
    assert.strictEqual(Dsh.projectKey("/work/my app"), "--work-my~0020app--");
    assert.strictEqual(Dsh.projectKey(""), "--root--");
    assert.strictEqual(Dsh.encodeSegment("a/b"), "a~002Fb");
    assert.strictEqual(Dsh.encodeSegment(".."), "~002E~002E");
  });

  it.effect("sums the records after the counted ones and gives the last route and model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* home();
      const file = path.join(root, Dsh.logPath("/work", "s1"));
      yield* writeDshLog(file, [
        JSON.stringify({ version: 4 }),
        dshMessage("p", "one", { input: 100, output: 10, cacheRead: 1000, cacheWrite: 5 }),
        JSON.stringify({ type: "user/message", data: {} }),
        dshMessage("p", "two", { input: 30, output: 3, cacheRead: 200, cacheWrite: 0 }),
      ]);
      const all = yield* Dsh.readUsage(root, "/work", "s1", 0);
      assert.deepStrictEqual(all, {
        records: 2,
        input: 130,
        output: 13,
        cacheRead: 1200,
        cacheWrite: 5,
        model: "p/two",
        tokens: true,
      });
      const after = yield* Dsh.readUsage(root, "/work", "s1", 1);
      assert.strictEqual(after.input, 30);
      assert.strictEqual(after.records, 2);
      const none = yield* Dsh.readUsage(root, "/work", "s1", 2);
      assert.isFalse(none.tokens);
      assert.strictEqual(none.model, "");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("gives no tokens for a record with no usage field", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* home();
      yield* writeDshLog(path.join(root, Dsh.logPath("/work", "s1")), [
        JSON.stringify({ version: 4 }),
        dshMessage("p", "one", null),
      ]);
      const usage = yield* Dsh.readUsage(root, "/work", "s1", 0);
      assert.isFalse(usage.tokens);
      assert.strictEqual(usage.model, "p/one");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails for a missing log and for another version", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* home();
      const missing = yield* Effect.flip(Dsh.readUsage(root, "/work", "missing", 0));
      assert.isDefined(missing);
      yield* writeDshLog(path.join(root, Dsh.logPath("/work", "old")), [
        JSON.stringify({ version: 3 }),
      ]);
      const wrong = yield* Effect.flip(Dsh.readUsage(root, "/work", "old", 0));
      assert.match(String(wrong.cause), /version 3, want 4/);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads DSH_HOME as dsh reads it", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* readHome({ DSH_HOME: "/data/dsh", HOME: "/home/u" }), "/data/dsh");
      assert.strictEqual(yield* readHome({ DSH_HOME: " ", HOME: "/home/u" }), "/home/u/.dsh");
      assert.strictEqual(yield* readHome({ DSH_HOME: "~/x", HOME: "/home/u" }), "/home/u/x");
      assert.strictEqual(yield* readHome({ DSH_HOME: "~", HOME: "/home/u" }), "/home/u");
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

const read = (root: string, session: string, after: number) =>
  Antigravity.readUsage(`${root}/.gemini/antigravity-acp`, session, after);

describe("the Antigravity conversation database", () => {
  it.effect("sums the rows after the highest counted idx and gives the last model", () =>
    Effect.gen(function* () {
      const root = yield* home();
      yield* writeConversation(root, "c1", [
        [1, metadata({ input: 100, output: 10, cacheRead: 1000 }, "gemini-a")],
        [2, metadata({ input: 20, output: 2, cacheRead: 0 }, "")],
        [3, metadata(null, "gemini-b")],
      ]);
      const first = yield* read(root, "c1", -1);
      assert.deepStrictEqual(first, {
        highestIdx: 3,
        input: 120,
        output: 12,
        cacheRead: 1000,
        model: "gemini-b",
        tokens: true,
      });
      const second = yield* read(root, "c1", 2);
      assert.strictEqual(second.highestIdx, 3);
      assert.isFalse(second.tokens);
      assert.strictEqual(second.model, "");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("gives no tokens and the highest idx for a row that it cannot parse", () =>
    Effect.gen(function* () {
      const root = yield* home();
      yield* writeConversation(root, "c1", [
        [1, metadata({ input: 100, output: 10, cacheRead: 0 }, "gemini-a")],
        [2, new Uint8Array([0x0a, 0xff])],
      ]);
      const usage = yield* read(root, "c1", -1);
      assert.strictEqual(usage.highestIdx, 2);
      assert.isFalse(usage.tokens);
      assert.strictEqual(usage.input, 0);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("fails for a missing database", () =>
    Effect.gen(function* () {
      const root = yield* home();
      const error = yield* Effect.flip(read(root, "missing", -1));
      assert.isDefined(error);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
