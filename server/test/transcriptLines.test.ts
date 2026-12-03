import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { lineOf, Row } from "../src/transcript/Line.ts";

const lineFor = (kind: typeof Row.Type.kind, content: object, folded = false) =>
  lineOf(
    { id: 7, session: 3, time: "2026-12-01T10:00:00Z", kind, json: JSON.stringify(content) },
    folded,
  );

describe("the text of a transcript line", () => {
  it.effect("of a prompt is its first line, and the body is the full text of a longer prompt", () =>
    Effect.gen(function* () {
      const short = yield* lineFor("prompt", { text: "Plan" });
      const long = yield* lineFor("prompt", { text: "Plan\nthe work" }, true);
      assert.deepStrictEqual(
        [short.text, short.body, short.folded, short.error],
        ["Plan", "", false, false],
      );
      assert.deepStrictEqual(
        [long.text, long.body, long.folded, long.error],
        ["Plan…", "Plan\nthe work", true, false],
      );
    }),
  );

  it.effect("of a Mobius tool call with a result has the arguments and the result", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("mcp_call", {
        tool: "list_tasks",
        arguments: { b: [2, "<x>"], a: 1 },
        result: "ok",
      });
      assert.strictEqual(line.text, "mobius · list_tasks");
      assert.strictEqual(line.body, '{"a":1,"b":[2,"<x>"]} → ok');
      assert.strictEqual(line.error, false);
    }),
  );

  it.effect("of a Mobius tool call with an error has the error and the error flag", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("mcp_call", {
        tool: "stop_task",
        arguments: {},
        error: "no task",
      });
      assert.strictEqual(line.text, "mobius · stop_task");
      assert.strictEqual(line.body, "{} → no task");
      assert.strictEqual(line.error, true);
    }),
  );

  it.effect("of an error is its first line with the error flag", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("error", { message: "boom\nat line 2" });
      assert.deepStrictEqual(
        [line.text, line.body, line.error],
        ["boom…", "boom\nat line 2", true],
      );
    }),
  );

  it.effect("of a check is its first line", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("check", { text: ".mobius/check started." });
      assert.deepStrictEqual(
        [line.text, line.body, line.error],
        [".mobius/check started.", "", false],
      );
    }),
  );

  it.effect("of a message chunk and of a thought chunk has the first 3 lines of the text", () =>
    Effect.gen(function* () {
      const text = "one\ntwo\nthree\nfour";
      const message = yield* lineFor("update", {
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      const thought = yield* lineFor("update", {
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
      });
      assert.deepStrictEqual([message.text, message.body], ["message", "one\ntwo\nthree…"]);
      assert.deepStrictEqual([thought.text, thought.body], ["thought", "one\ntwo\nthree…"]);
    }),
  );

  it.effect("of a tool call of a Mobius tool has the tool and the name in the Harness", () =>
    Effect.gen(function* () {
      const meta = yield* lineFor("update", {
        update: {
          sessionUpdate: "tool_call",
          title: "mcp__mobius__list_tasks",
          _meta: { mcp: { server: "mobius", tool: "list_tasks" } },
        },
      });
      const claude = yield* lineFor("update", {
        update: {
          sessionUpdate: "tool_call",
          _meta: { claudeCode: { toolName: "mcp__mobius__start_task" } },
        },
      });
      assert.deepStrictEqual(
        [meta.text, meta.harnessToolName],
        ["mobius · list_tasks", "mcp__mobius__list_tasks"],
      );
      assert.deepStrictEqual(
        [claude.text, claude.harnessToolName],
        ["mobius · start_task", "mcp__mobius__start_task"],
      );
    }),
  );

  it.effect("of a tool call update has the title and the output of the content blocks", () =>
    Effect.gen(function* () {
      const titled = yield* lineFor("update", {
        update: {
          sessionUpdate: "tool_call_update",
          title: "Read file",
          content: [
            { type: "content", content: { type: "text", text: "first" } },
            { type: "content", content: { type: "image", data: "AA" } },
            { type: "content", content: { type: "text", text: "second" } },
          ],
        },
      });
      const untitled = yield* lineFor("update", { update: { sessionUpdate: "tool_call" } });
      const other = yield* lineFor("update", { update: { sessionUpdate: "plan" } });
      assert.deepStrictEqual(
        [titled.text, titled.body, titled.harnessToolName],
        ["tool call update · Read file", "first\nsecond", ""],
      );
      assert.deepStrictEqual([untitled.text, untitled.body], ["tool call", ""]);
      assert.strictEqual(other.text, "plan");
    }),
  );

  it.effect("ends a text that has more than 300 characters with an ellipsis", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("update", {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "é".repeat(301) },
        },
      });
      assert.strictEqual(line.body, `${"é".repeat(300)}…`);
    }),
  );
});

describe("the raw text of a transcript line", () => {
  const image = {
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "1",
      content: [
        {
          type: "content",
          content: { type: "image", mimeType: "image/png", data: "AAAABBBBCCCC" },
        },
      ],
    },
  };

  it.effect("has the size of the data of each image in place of the data", () =>
    Effect.gen(function* () {
      const line = yield* lineFor("update", image);
      assert.strictEqual(
        line.raw,
        '{"update":{"content":[{"content":{"data":"<12 bytes>","mimeType":"image/png","type":"image"},"type":"content"}],"sessionUpdate":"tool_call_update","toolCallId":"1"}}',
      );
    }),
  );

  it.effect("is the stored text when the row has no image data", () =>
    Effect.gen(function* () {
      const stored =
        '{ "update" : {"sessionUpdate":"tool_call_update","content":[{"content":{"type":"text","text":"done"}}]} }';
      const line = yield* lineOf(
        { id: 7, session: 3, time: "2026-12-01T10:00:00Z", kind: "update", json: stored },
        false,
      );
      assert.strictEqual(line.raw, stored);
    }),
  );
});
