import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { SqlClient } from "effect/sql";
import type { UsageSubject, UsageTurnEnd } from "../src/api/TurnUsage.ts";
import { TurnUsage } from "../src/TurnUsage.ts";
import * as Dsh from "../src/usage/Dsh.ts";
import { dshMessage, metadata, writeConversation, writeDshLog } from "./usageKit.ts";
import { testDatabase } from "./testDatabase.ts";

const services = TurnUsage.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const subject = (harness: string): typeof UsageSubject.Type => ({
  task: 0,
  issue: 41,
  workstream: 12,
  organization: "owner",
  repository: "owner/shop",
  role: "Implementer",
  harness,
  model: "opus",
  effort: "high",
});

const turnEnd = (
  session: number,
  harness: string,
  rest: Partial<typeof UsageTurnEnd.Type> = {},
): typeof UsageTurnEnd.Type => ({
  session,
  subject: subject(harness),
  acpSession: "",
  dir: "/work",
  stopReason: "end_turn",
  failed: false,
  ...rest,
});

const addSession = Effect.fn("addSession")(function* (id: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization)
    VALUES (${id}, 'Implementer', 'claude-code', 'opus', 'owner/shop', 12, '2026-10-04T23:00:00Z', 'owner')`;
});

const rows = Effect.fn("rows")(function* (session: number) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    task: number | null;
    issue: number | null;
    effort: string | null;
    reported_model: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    cost_usd: number | null;
  }>`SELECT task, issue, effort, reported_model, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, cost_usd FROM turn_usage WHERE session = ${session} ORDER BY id`;
});

const context = Effect.fn("context")(function* (session: number) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    context_used: number | null;
    context_size: number | null;
  }>`SELECT context_used, context_size FROM sessions WHERE id = ${session}`;
  return row;
});

const sized = (used: number, size: number) => ({
  session: 5,
  harness: "claude-code",
  turn: false,
  update: { used, size },
});

const costUpdate = (amount: number, turn: boolean, session: number) => ({
  session,
  harness: "claude-code",
  turn,
  update: { used: 1, size: 2, cost: { currency: "USD", amount } },
});

describe("the usage rows of the agent turns", () => {
  it.layer(services)((layered) => {
    layered.effect("a Claude Code turn has the tokens, the model and the cost of the turn", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(1);
        yield* usage.startTurn(1);
        yield* usage.update({
          session: 1,
          harness: "claude-code",
          turn: true,
          update: {
            used: 1,
            size: 2,
            cost: { currency: "USD", amount: 1.5 },
            _meta: { "_claude/model": "claude-opus-5" },
          },
        });
        yield* usage.endTurn(
          turnEnd(1, "claude-code", {
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              cachedReadTokens: 3000,
              cachedWriteTokens: 400,
            },
          }),
        );
        yield* usage.startTurn(1);
        yield* usage.update(costUpdate(2, true, 1));
        yield* usage.endTurn(turnEnd(1, "claude-code"));
        const [first, second] = yield* rows(1);
        assert.deepStrictEqual(first, {
          task: null,
          issue: 41,
          effort: "high",
          reported_model: "claude-opus-5",
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 3000,
          cache_write_tokens: 400,
          cost_usd: 1.5,
        });
        assert.strictEqual(second?.cost_usd, 0.5);
        assert.isNull(second?.input_tokens);
      }),
    );

    layered.effect("a cost total that falls gives the new total as the cost of the turn", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(2);
        yield* usage.startTurn(2);
        yield* usage.update(costUpdate(5, true, 2));
        yield* usage.endTurn(turnEnd(2, "claude-code"));
        yield* usage.startTurn(2);
        yield* usage.update(costUpdate(1, true, 2));
        yield* usage.endTurn(turnEnd(2, "claude-code"));
        assert.deepStrictEqual(
          (yield* rows(2)).map((row) => row.cost_usd),
          [5, 1],
        );
      }),
    );

    layered.effect(
      "a turn with no data has a row with null values, and a failed turn has none",
      () =>
        Effect.gen(function* () {
          const usage = yield* TurnUsage;
          yield* addSession(3);
          yield* usage.startTurn(3);
          yield* usage.endTurn(turnEnd(3, "dsh"));
          yield* usage.startTurn(3);
          yield* usage.endTurn(turnEnd(3, "dsh", { failed: true }));
          yield* usage.startTurn(3);
          yield* usage.endTurn(turnEnd(3, "dsh", { stopReason: "cancelled" }));
          const all = yield* rows(3);
          assert.strictEqual(all.length, 1);
          assert.isNull(all[0]?.input_tokens);
          assert.isNull(all[0]?.cost_usd);
        }),
    );

    layered.effect("a turn that ends with an error keeps the cost of the turn", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(4);
        yield* usage.startTurn(4);
        yield* usage.update(costUpdate(2, true, 4));
        yield* usage.endTurn(turnEnd(4, "claude-code", { failed: true }));
        assert.deepStrictEqual(
          (yield* rows(4)).map((row) => row.cost_usd),
          [2],
        );
      }),
    );

    layered.effect(
      "the context of the session is its largest usage_update, also outside a turn",
      () =>
        Effect.gen(function* () {
          const usage = yield* TurnUsage;
          yield* addSession(5);
          yield* usage.update(sized(5000, 200000));
          yield* usage.update(sized(3000, 100000));
          yield* usage.update(sized(7000, 300000));
          yield* usage.end({ session: 5, subject: subject("claude-code"), keep: false });
          assert.deepStrictEqual(yield* context(5), { context_used: 7000, context_size: 300000 });
        }),
    );

    layered.effect("the end of the session adds a row with the cost of the autonomous turns", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(6);
        yield* usage.startTurn(6);
        yield* usage.update(costUpdate(1, true, 6));
        yield* usage.endTurn(turnEnd(6, "claude-code"));
        yield* usage.update(costUpdate(3, false, 6));
        yield* usage.end({ session: 6, subject: subject("claude-code"), keep: false });
        assert.deepStrictEqual(
          (yield* rows(6)).map((row) => row.cost_usd),
          [1, 2],
        );
      }),
    );

    layered.effect("the tokens of a Devin turn are the sum of its model calls", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(7);
        yield* usage.startTurn(7);
        for (const [input, output] of [
          [100, 5],
          [20, 1],
        ] as const) {
          yield* usage.update({
            session: 7,
            harness: "devin",
            turn: true,
            update: {
              _meta: { "cognition.ai/inputTokens": input, "cognition.ai/outputTokens": output },
            },
          });
        }
        yield* usage.endTurn(turnEnd(7, "devin"));
        const [row] = yield* rows(7);
        assert.strictEqual(row?.input_tokens, 120);
        assert.strictEqual(row?.output_tokens, 6);
        assert.isNull(row?.cache_write_tokens);
      }),
    );

    layered.effect("a Codex turn has the tokens and the model of the result", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(8);
        yield* usage.startTurn(8);
        yield* usage.endTurn(
          turnEnd(8, "codex", {
            usage: {
              inputTokens: 18745,
              outputTokens: 257,
              cachedReadTokens: 33280,
              cachedWriteTokens: 0,
            },
            meta: { quota: { model_usage: [{ model: "gpt-5.6-luna" }] } },
          }),
        );
        const [row] = yield* rows(8);
        assert.strictEqual(row?.input_tokens, 18745);
        assert.strictEqual(row?.cache_write_tokens, 0);
        assert.strictEqual(row?.reported_model, "gpt-5.6-luna");
        assert.isNull(row?.cost_usd);
      }),
    );

    layered.effect("a continued dsh round counts only the records after the earlier rows", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-dsh-" });
        const file = path.join(root, Dsh.logPath("/work", "acp-1"));
        yield* addSession(9);
        yield* addSession(10);
        const provide = Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ DSH_HOME: root })),
        );
        yield* writeDshLog(file, [
          JSON.stringify({ version: 4 }),
          dshMessage("p", "one", { input: 100, output: 10, cacheRead: 1000, cacheWrite: 5 }),
        ]);
        yield* usage.startTurn(9);
        yield* usage.endTurn(turnEnd(9, "dsh", { acpSession: "acp-1" })).pipe(provide);
        yield* usage.end({ session: 9, subject: subject("dsh"), keep: true });
        yield* writeDshLog(file, [
          JSON.stringify({ version: 4 }),
          dshMessage("p", "one", { input: 100, output: 10, cacheRead: 1000, cacheWrite: 5 }),
          dshMessage("p", "two", { input: 30, output: 3, cacheRead: 200, cacheWrite: 0 }),
        ]);
        yield* usage.continueSession(9, 10);
        yield* usage.startTurn(10);
        yield* usage.endTurn(turnEnd(10, "dsh", { acpSession: "acp-1" })).pipe(provide);
        assert.strictEqual((yield* rows(9))[0]?.input_tokens, 100);
        const [continued] = yield* rows(10);
        assert.strictEqual(continued?.input_tokens, 30);
        assert.strictEqual(continued?.cache_write_tokens, 0);
        assert.strictEqual(continued?.reported_model, "p/two");
      }).pipe(Effect.scoped),
    );

    layered.effect(
      "a continued Antigravity round counts only the rows after the earlier rows",
      () =>
        Effect.gen(function* () {
          const usage = yield* TurnUsage;
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-agy-" });
          yield* addSession(11);
          yield* addSession(12);
          const provide = Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root })),
          );
          yield* writeConversation(root, "acp-2", [
            [1, metadata({ input: 100, output: 10, cacheRead: 1000 }, "gemini-a")],
          ]);
          yield* usage.startTurn(11);
          yield* usage.endTurn(turnEnd(11, "antigravity", { acpSession: "acp-2" })).pipe(provide);
          yield* usage.end({ session: 11, subject: subject("antigravity"), keep: true });
          yield* writeConversation(root, "acp-2", [
            [2, metadata({ input: 30, output: 3, cacheRead: 200 }, "gemini-b")],
          ]);
          yield* usage.continueSession(11, 12);
          yield* usage.startTurn(12);
          yield* usage.endTurn(turnEnd(12, "antigravity", { acpSession: "acp-2" })).pipe(provide);
          assert.strictEqual((yield* rows(11))[0]?.input_tokens, 100);
          const [continued] = yield* rows(12);
          assert.strictEqual(continued?.input_tokens, 30);
          assert.strictEqual(continued?.cache_read_tokens, 200);
          assert.strictEqual(continued?.reported_model, "gemini-b");
          assert.isNull(continued?.cache_write_tokens);
        }).pipe(Effect.scoped),
    );

    layered.effect("a turn with no log of its Harness has a row with null tokens", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-agy-" });
        yield* addSession(13);
        yield* usage.startTurn(13);
        yield* usage
          .endTurn(turnEnd(13, "antigravity", { acpSession: "missing" }))
          .pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: root }))));
        const [row] = yield* rows(13);
        assert.isNull(row?.input_tokens);
      }).pipe(Effect.scoped),
    );

    layered.effect("a continued session has its own context", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(15);
        yield* addSession(16);
        yield* usage.update({ ...sized(9000, 200000), session: 15 });
        yield* usage.end({ session: 15, subject: subject("claude-code"), keep: true });
        yield* usage.continueSession(15, 16);
        yield* usage.update({ ...sized(2000, 100000), session: 16 });
        yield* usage.end({ session: 16, subject: subject("claude-code"), keep: false });
        assert.deepStrictEqual(yield* context(15), { context_used: 9000, context_size: 200000 });
        assert.deepStrictEqual(yield* context(16), { context_used: 2000, context_size: 100000 });
      }),
    );

    layered.effect("a forgotten session starts again with no cost", () =>
      Effect.gen(function* () {
        const usage = yield* TurnUsage;
        yield* addSession(14);
        yield* usage.update(costUpdate(4, true, 14));
        yield* usage.forget(14);
        yield* usage.end({ session: 14, subject: subject("claude-code"), keep: false });
        assert.lengthOf(yield* rows(14), 0);
      }),
    );
  });
});
