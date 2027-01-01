import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { InboxEntry } from "../src/api/Inbox.ts";
import { makeTestServer, TestServer } from "./testServer.ts";

const List = Schema.Struct({ data: Schema.Array(InboxEntry) });
const RecordBody = Schema.Struct({ record: Schema.String });
const ErrorBody = Schema.Struct({ error: Schema.String });

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* makeTestServer({});
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream,
          issue, title, reason, text, link, pull_request, time, chat_message)
        VALUES (1, 'full disk', 'acme', 'acme/shop', 'acme/shop', 20, 0, '', 'The disk is full', '', '', 0,
                '2026-12-01T10:00:00Z', NULL),
               (2, 'ready for review', 'acme', 'acme/shop', 'acme/shop', 20, 41, 'Fix the footer', 'Ready', '',
                'https://github.com/acme/shop/issues/41', 9, '2026-12-01T11:00:00Z', NULL),
               (3, 'owner action', 'acme', 'acme/shop', 'acme/shop', 20, 41, 'Check it', 'Do it', '', '', 0,
                '2026-12-01T12:00:00Z', NULL),
               (4, 'Lead failed', 'acme', 'acme/shop', 'acme/shop', 20, 0, '', 'Failed', 'Plan the API', '', 0,
                '2026-12-01T13:00:00Z', 7)`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    server.fakeGo.setMergeQueue(2, { place: 1, size: 2 });
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const doneForm = (parts: (form: FormData) => void) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const form = new FormData();
    parts(form);
    return yield* server.client.execute(
      HttpClientRequest.bodyFormData(HttpClientRequest.post("/api/inbox/3/done"), form),
    );
  });

const send = (method: "GET" | "POST", path: string, body?: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.make(method)(path);
    return yield* server.client.execute(
      body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    );
  });

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the Inbox routes of the Bun process", (it) => {
  it.effect("list the open items oldest first with the queue place of Go", () =>
    Effect.gen(function* () {
      const response = yield* send("GET", "/api/inbox");

      assert.strictEqual(response.status, 200);
      const { data } = yield* HttpClientResponse.schemaBodyJson(List)(response);
      assert.deepStrictEqual(
        data.map((item) => [item.id, item.mergeQueuePlace, item.mergeQueueSize]),
        [
          [1, null, 0],
          [2, 1, 2],
          [3, null, 0],
          [4, null, 0],
        ],
      );
      assert.strictEqual(data[1]?.pullRequestUrl, "https://github.com/acme/shop/pull/9");
    }),
  );

  it.effect("format an item for Go", () =>
    Effect.gen(function* () {
      const response = yield* send("POST", "/internal/inbox/format", { id: 2 });

      assert.strictEqual(response.status, 200);
      const item = yield* HttpClientResponse.schemaBodyJson(InboxEntry)(response);
      assert.strictEqual(item.kind, "ready for review");
      assert.strictEqual(item.mergeQueuePlace, 1);
    }),
  );

  it.effect("refuse the dismiss of an open owner action with 409 and the error body", () =>
    Effect.gen(function* () {
      const response = yield* send("POST", "/api/inbox/3/dismiss");

      assert.strictEqual(response.status, 409);
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
      assert.strictEqual(body.error, "Mark the action as done. The task waits for it.");
    }),
  );

  it.effect("answer 400 for an id that is not a number", () =>
    Effect.gen(function* () {
      const response = yield* send("POST", "/api/inbox/abc/dismiss");

      assert.strictEqual(response.status, 400);
    }),
  );

  it.effect("dismiss an item, give the Record, and send it to the chat", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* send("POST", "/api/inbox/1/dismiss");

      assert.strictEqual(response.status, 200);
      const body = yield* HttpClientResponse.schemaBodyJson(RecordBody)(response);
      assert.strictEqual(body.record, 'You dismissed the item "The disk is full".');
      assert.deepStrictEqual(
        server.go.records.map((record) => record.text),
        [body.record],
      );
      const list = yield* HttpClientResponse.schemaBodyJson(List)(yield* send("GET", "/api/inbox"));
      assert.deepStrictEqual(
        list.data.map((item) => item.id),
        [2, 3, 4],
      );
    }),
  );

  it.effect("send a failed message again and give the Record", () =>
    Effect.gen(function* () {
      const response = yield* send("POST", "/api/inbox/4/send");

      assert.strictEqual(response.status, 200);
      const body = yield* HttpClientResponse.schemaBodyJson(RecordBody)(response);
      assert.strictEqual(body.record, 'You sent the failed message "Plan the API" again.');
    }),
  );

  it.effect("refuse the send again of an item with no message with 409 and the error body", () =>
    Effect.gen(function* () {
      const response = yield* send("POST", "/api/inbox/1/send");

      assert.strictEqual(response.status, 409);
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
      assert.strictEqual(body.error, "This item has no message to send again.");
    }),
  );

  it.effect("mark an owner action as done with a note and attachments", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* doneForm((form) => {
        form.append("note", "Done.\r\nChecked.");
        form.append(
          "images",
          new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
          "a.png",
        );
        form.append(
          "inboxItems",
          JSON.stringify({ reference: "#9", title: "B", reason: "Waits", link: "" }),
        );
        form.append("voice", "true");
        form.append("voiceSeconds", "7");
      });

      assert.strictEqual(response.status, 200);
      const body = yield* HttpClientResponse.schemaBodyJson(
        Schema.Struct({ data: InboxEntry, record: Schema.String }),
      )(response);
      assert.strictEqual(body.data.id, 3);
      assert.strictEqual(body.record, 'You marked the action "Check it" of #41 as done.');
      assert.deepStrictEqual(server.go.doneOwnerActions, [{ id: 3, note: "Done.\nChecked." }]);
      const [message] = server.go.ownerMessages;
      assert.strictEqual(message?.route, "/internal/inbox/post-owner-message");
      assert.strictEqual(message.body.text, "Done.\nChecked.");
      assert.deepStrictEqual(message.body.images, [{ mimeType: "image/png", data: "AQID" }]);
      assert.deepStrictEqual(
        message.body.inboxItems.map((card) => card.reference),
        ["#9"],
      );
      assert.strictEqual(message.body.voice, true);
      assert.strictEqual(message.body.voiceSeconds, 7);
    }),
  );

  it.effect("answer 400 for an answer of an item with no issue and for an empty answer", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const answer = (id: number, text: string) => {
        const form = new FormData();
        form.append("text", text);
        return server.client.execute(
          HttpClientRequest.bodyFormData(HttpClientRequest.post(`/api/inbox/${id}/answer`), form),
        );
      };

      const noIssue = yield* answer(4, "Cents.\r\nNow.");
      const empty = yield* answer(4, " ");
      const unknown = yield* answer(99, "Cents.");

      assert.deepStrictEqual([noIssue.status, empty.status, unknown.status], [400, 400, 404]);
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(noIssue);
      assert.strictEqual(body.error, "The Inbox item has no issue.");
    }),
  );

  it.effect("refuse an image that is not PNG, JPEG, GIF or WebP with 400", () =>
    Effect.gen(function* () {
      const response = yield* doneForm((form) => {
        form.append("note", "");
        form.append("images", new Blob([new Uint8Array([1])], { type: "image/bmp" }), "a.bmp");
      });

      assert.strictEqual(response.status, 400);
    }),
  );

  it.effect("refuse an image over 5 MB with 400", () =>
    Effect.gen(function* () {
      const response = yield* doneForm((form) => {
        form.append("note", "");
        form.append(
          "images",
          new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: "image/png" }),
          "a.png",
        );
      });

      assert.strictEqual(response.status, 400);
    }),
  );

  it.effect("refuse the done of an item that is no todo or action with 409", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const form = new FormData();
      form.append("note", "");
      const response = yield* server.client.execute(
        HttpClientRequest.bodyFormData(HttpClientRequest.post("/api/inbox/1/done"), form),
      );

      assert.strictEqual(response.status, 409);
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
      assert.strictEqual(
        body.error,
        "This item is not an open todo or an open action of the Owner.",
      );
    }),
  );

  it.effect("answer 404 for an unknown item", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const form = new FormData();
      form.append("note", "");
      const response = yield* server.client.execute(
        HttpClientRequest.bodyFormData(HttpClientRequest.post("/api/inbox/99/done"), form),
      );

      assert.strictEqual(response.status, 404);
    }),
  );
});
