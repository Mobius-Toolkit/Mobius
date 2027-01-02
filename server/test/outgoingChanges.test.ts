import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { CopyState } from "../src/CopyState.ts";
import { IncomingEvents } from "../src/IncomingEvents.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "owner/shop";
const appLogin = "mobius[bot]";

interface Comment {
  readonly id: number;
  readonly number: number;
  readonly login: string;
  body: string;
  readonly root?: number;
}

interface Thread {
  readonly id: string;
  readonly comment: number;
  resolved: boolean;
}

// A fake GitHub. failCreate and refuseCreate act on the next create of a comment, and loseAnswer makes the comment and
// answers with the status 500.
const github = {
  comments: new Array<Comment>(),
  reviewComments: new Array<Comment>(),
  threads: new Array<Thread>(),
  requests: new Array<string>(),
  nextId: 100,
  failCreate: 0,
  refuseCreate: 0,
  loseAnswer: false,
  refuseList: 0,
  resolve: "ok" as "ok" | "forbidden" | "limited",
  // pageSize is the number of threads of a page, or 0 for one page of all threads.
  pageSize: 0,
  // labels holds the labels of each issue that exists on the fake GitHub.
  labels: new Map<number, Array<string>>(),
  failLabel: 0,
};

const reset = () => {
  github.comments.length = 0;
  github.reviewComments.length = 0;
  github.threads.length = 0;
  github.requests.length = 0;
  github.nextId = 100;
  github.failCreate = 0;
  github.refuseCreate = 0;
  github.loseAnswer = false;
  github.refuseList = 0;
  github.resolve = "ok";
  github.pageSize = 0;
  github.labels.clear();
  github.failLabel = 0;
};

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const shown = (comment: Comment) => ({
  id: comment.id,
  html_url: `https://github.test/${shop}/${comment.number}#c${comment.id}`,
  user: { login: comment.login },
  body: comment.body,
});

const createComment = (list: Array<Comment>, number: number, body: string, root?: number) => {
  if (github.failCreate > 0) {
    github.failCreate--;
    return json({ message: "Server Error" }, 500);
  }
  if (github.refuseCreate > 0) {
    github.refuseCreate--;
    return json({ message: "Not Found" }, 404);
  }
  const created: Comment = {
    id: github.nextId++,
    number,
    login: appLogin,
    body,
    ...(root === undefined ? {} : { root }),
  };
  list.push(created);
  return github.loseAnswer ? json({ message: "Server Error" }, 500) : json(shown(created), 201);
};

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const address = new URL(String(url));
  const method = init?.method ?? "GET";
  const body: { body?: string; query?: string; variables?: { id?: string } } =
    typeof init?.body === "string" ? JSON.parse(init.body) : {};
  github.requests.push(`${method} ${address.pathname}`);
  const issueLabels = /^\/repos\/owner\/shop\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(
    address.pathname,
  );
  if (issueLabels !== null) {
    const labels = github.labels.get(Number(issueLabels[1]));
    if (labels === undefined) {
      return json({ message: "Not Found" }, 404);
    }
    if (github.failLabel > 0) {
      github.failLabel--;
      return json({ message: "Not Found" }, 404);
    }
    if (method === "POST") {
      labels.push(...(JSON.parse(String(init?.body)) as { labels: Array<string> }).labels);
    } else {
      labels.splice(
        0,
        labels.length,
        ...labels.filter((name) => name !== decodeURIComponent(issueLabels[2] ?? "")),
      );
    }
    return json(labels.map((name) => ({ name })));
  }
  const issueRead = /^\/repos\/owner\/shop\/issues\/(\d+)$/.exec(address.pathname);
  if (issueRead !== null && method === "GET") {
    const labels = github.labels.get(Number(issueRead[1]));
    return labels === undefined
      ? json({ message: "Not Found" }, 404)
      : json({ id: 1, number: Number(issueRead[1]), title: "t", state: "open", labels });
  }
  const issueComments = /^\/repos\/owner\/shop\/issues\/(\d+)\/comments$/.exec(address.pathname);
  if (issueComments !== null) {
    const number = Number(issueComments[1]);
    if (method === "POST") {
      return createComment(github.comments, number, body.body ?? "");
    }
    if (github.refuseList > 0) {
      return json({ message: "Not Found" }, 404);
    }
    return json(github.comments.filter((comment) => comment.number === number).map(shown));
  }
  const replies = /^\/repos\/owner\/shop\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(
    address.pathname,
  );
  if (replies !== null) {
    return createComment(
      github.reviewComments,
      Number(replies[1]),
      body.body ?? "",
      Number(replies[2]),
    );
  }
  const reviewList = /^\/repos\/owner\/shop\/pulls\/(\d+)\/comments$/.exec(address.pathname);
  if (reviewList !== null) {
    return json(
      github.reviewComments
        .filter((comment) => comment.number === Number(reviewList[1]))
        .map(shown),
    );
  }
  const update = /^\/repos\/owner\/shop\/issues\/comments\/(\d+)$/.exec(address.pathname);
  if (update !== null && method === "PATCH") {
    const found = github.comments.find((comment) => comment.id === Number(update[1]));
    if (found === undefined) {
      return json({ message: "Not Found" }, 404);
    }
    found.body = body.body ?? "";
    return json(shown(found));
  }
  if (address.pathname === "/graphql") {
    if (body.query?.includes("resolveReviewThread") === true) {
      if (github.resolve === "forbidden") {
        return json({
          data: null,
          errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
        });
      }
      if (github.resolve === "limited") {
        return json({ data: null, errors: [{ type: "RATE_LIMITED", message: "slow down" }] });
      }
      const found = github.threads.find((thread) => thread.id === body.variables?.id);
      if (found !== undefined) {
        found.resolved = true;
      }
      return json({ data: { resolveReviewThread: { clientMutationId: null } } });
    }
    const after =
      github.pageSize > 0 && body.query?.includes("node(id:") === true ? github.pageSize : 0;
    const end = github.pageSize > 0 ? after + github.pageSize : github.threads.length;
    const connection = {
      nodes: github.threads.slice(after, end).map((thread) => ({
        id: thread.id,
        isResolved: thread.resolved,
        comments: { nodes: [{ databaseId: thread.comment }] },
      })),
      pageInfo: { hasNextPage: end < github.threads.length, endCursor: String(end) },
    };
    if (body.query?.includes("node(id:") === true) {
      return json({ data: { node: { page: connection } } });
    }
    const alias = /(pr\d+): pullRequest/.exec(body.query ?? "")?.[1] ?? "pr0";
    return json({ data: { repository: { [alias]: { id: "PR_1", reviewThreads: connection } } } });
  }
  return json({ message: "Not Found" }, 404);
};

const repository: Repository = {
  fullName: shop,
  owner: "owner",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const sentByGo = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const remaining = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const published = Ref.makeUnsafe<ReadonlyArray<number>>([]);
// markSent is what Go does for a change that it sends: it marks the row sent.
const markSent = Ref.makeUnsafe<(id: number) => Effect.Effect<void>>(() => Effect.void);

const services = OutgoingChanges.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoSocket)({
      sendField: (_name, id) =>
        Ref.update(sentByGo, (all) => [...all, id]).pipe(
          Effect.andThen(Ref.get(markSent)),
          Effect.flatMap((mark) => mark(id)),
          Effect.andThen(Ref.get(remaining)),
          Effect.map((ids) => ({ stays: false, remaining: ids.includes(id) })),
        ),
    }),
    Layer.mock(GoNotices)({
      publishInbox: (id) => Ref.update(published, (all) => [...all, id]),
    }),
    CopyState.layer.pipe(Layer.provide(Layer.mock(GoSocket)({ publishWorkstreams: Effect.void }))),
    IncomingEvents.layer,
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const at = "2026-10-04T10:00:00Z";

const prepare = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  reset();
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM tasks`;
  yield* sql`DELETE FROM inbox_items`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`DELETE FROM own_writes`;
  yield* sql`DELETE FROM label_changes`;
  yield* Ref.set(sentByGo, []);
  yield* Ref.set(remaining, []);
  yield* Ref.set(published, []);
  yield* Ref.set(markSent, () => Effect.void);
});

const addChange = (
  field: string,
  number: number,
  text: string,
  options: { readonly replyTo?: number; readonly createdAt?: string } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [added] = yield* sql<{ id: number }>`
      INSERT INTO outgoing_changes (integration, repository, number, reply_to, field, text, status, created_at)
      VALUES ('github', ${shop}, ${number}, ${options.replyTo ?? null}, ${field}, ${text}, 'pending', ${options.createdAt ?? at})
      RETURNING id`;
    return added?.id ?? 0;
  });

const statuses = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ status: string }>`SELECT status FROM outgoing_changes ORDER BY id`;
  return rows.map((row) => row.status);
});

const marker = (id: number) => `\n\n<!-- mobius:write ${id} -->`;

describe("OutgoingChanges", () => {
  it.effect("sends a comment with its marker and marks the change sent", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const id = yield* addChange("comment", 60, "Use a smaller font.");

      yield* outgoing.sendNow(shop, id);

      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        [`Use a smaller font.${marker(id)}`],
      );
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a change that GitHub fails pending, and a later send posts it once", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const id = yield* addChange("comment", 60, "Use a smaller font.");
      github.failCreate = 1;

      yield* outgoing.sendNow(shop, id);
      assert.deepStrictEqual(github.comments, []);
      assert.deepStrictEqual(yield* statuses, ["pending"]);

      yield* outgoing.sendAll(shop);
      yield* outgoing.sendAll(shop);

      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        [`Use a smaller font.${marker(id)}`],
      );
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("finds the comment of a lost answer by its marker and posts it once", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const id = yield* addChange("comment", 60, "Use a smaller font.");
      github.loseAnswer = true;

      yield* outgoing.sendNow(shop, id);
      assert.strictEqual(github.comments.length, 1);
      assert.deepStrictEqual(yield* statuses, ["pending"]);
      github.loseAnswer = false;

      yield* outgoing.sendNow(shop, id);

      assert.strictEqual(github.comments.length, 1);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a change that GitHub refuses, and the next change of the item goes out", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const first = yield* addChange("comment", 60, "Use a smaller font.");
      const second = yield* addChange("comment", 60, "Use a bigger font.");
      github.failCreate = 1;
      yield* outgoing.sendNow(shop, first);
      github.refuseCreate = 1;

      yield* outgoing.sendAll(shop);

      assert.deepStrictEqual(yield* statuses, ["refused", "sent"]);
      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        [`Use a bigger font.${marker(second)}`],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a tried change whose comments GitHub refuses to read", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const first = yield* addChange("comment", 60, "Use a smaller font.");
      const second = yield* addChange("comment", 60, "Use a bigger font.");
      github.failCreate = 1;
      yield* outgoing.sendNow(shop, first);
      github.refuseList = 1;

      yield* outgoing.sendAll(shop);

      assert.deepStrictEqual(yield* statuses, ["refused", "sent"]);
      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        [`Use a bigger font.${marker(second)}`],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("sends nothing for a change that an earlier send sent", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const id = yield* addChange("comment", 60, "Use a smaller font.");

      yield* outgoing.sendAll(shop);
      yield* outgoing.sendNow(shop, id);

      assert.strictEqual(github.comments.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("waits for an older pending change of the item before it sends a later one", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const first = yield* addChange("comment", 60, "One.");
      const second = yield* addChange("comment", 60, "Two.");
      github.failCreate = 1;

      yield* outgoing.sendNow(shop, second);

      assert.deepStrictEqual(yield* statuses, ["pending", "pending"]);
      assert.deepStrictEqual(github.comments, []);

      yield* outgoing.sendNow(shop, second);

      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        [`One.${marker(first)}`, `Two.${marker(second)}`],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the comment of a review_comment, and an edit changes it and clears it", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      yield* sql`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, pull_request)
        VALUES (${shop}, 41, 12, 'working', ${at}, 42)`;
      yield* addChange("review_comment", 42, "Review started.");
      const edit = yield* addChange("review_comment_edit", 42, "Review stopped.");

      yield* outgoing.sendNow(shop, edit);

      assert.deepStrictEqual(
        github.comments.map((comment) => comment.body),
        ["Review stopped."],
      );
      const [task] = yield* sql<{
        comment: number | null;
      }>`SELECT review_comment AS comment FROM tasks`;
      assert.strictEqual(task?.comment, null);
      assert.deepStrictEqual(yield* statuses, ["sent", "sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an edit of a task with no review comment", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      yield* sql`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, pull_request)
        VALUES (${shop}, 41, 12, 'working', ${at}, 42)`;
      const edit = yield* addChange("review_comment_edit", 42, "Review stopped.");

      yield* outgoing.sendNow(shop, edit);

      assert.deepStrictEqual(yield* statuses, ["refused"]);
      assert.deepStrictEqual(github.comments, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not post a reply again after a lost answer, and resolves its thread", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      github.threads.push({ id: "thread-1", comment: 7, resolved: false });
      const id = yield* addChange("reply_resolve", 45, "Fixed in abc123.", { replyTo: 7 });
      github.loseAnswer = true;

      yield* outgoing.sendNow(shop, id);
      assert.strictEqual(github.reviewComments.length, 1);
      assert.deepStrictEqual(yield* statuses, ["pending"]);
      github.loseAnswer = false;

      yield* outgoing.sendNow(shop, id);

      assert.strictEqual(github.reviewComments.length, 1);
      assert.strictEqual(github.threads[0]?.resolved, true);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("finds the thread of a reply on a later page of the threads", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      github.threads.push({ id: "thread-1", comment: 3, resolved: false });
      github.threads.push({ id: "thread-2", comment: 7, resolved: false });
      github.pageSize = 1;
      const id = yield* addChange("reply_resolve", 45, "Fixed in abc123.", { replyTo: 7 });

      yield* outgoing.sendNow(shop, id);

      assert.deepStrictEqual(
        github.threads.map((thread) => thread.resolved),
        [false, true],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("marks a reply sent when GitHub refuses the resolve for all time", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      github.threads.push({ id: "thread-1", comment: 7, resolved: false });
      github.resolve = "forbidden";
      const id = yield* addChange("reply_resolve", 45, "Fixed in abc123.", { replyTo: 7 });

      yield* outgoing.sendNow(shop, id);

      assert.strictEqual(github.threads[0]?.resolved, false);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a reply pending when the resolve gets a rate limit error", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      github.threads.push({ id: "thread-1", comment: 7, resolved: false });
      github.resolve = "limited";
      const id = yield* addChange("reply_resolve", 45, "Fixed in abc123.", { replyTo: 7 });

      yield* outgoing.sendNow(shop, id);
      assert.deepStrictEqual(yield* statuses, ["pending"]);
      github.resolve = "ok";
      yield* outgoing.sendAll(shop);

      assert.strictEqual(github.reviewComments.length, 1);
      assert.strictEqual(github.threads[0]?.resolved, true);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the comment of a question in its Inbox item", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      yield* sql`INSERT INTO inbox_items (kind, repository, workstream_repository, workstream, issue, text, link, time)
        VALUES ('question', ${shop}, ${shop}, 12, 41, 'Cents?', '', ${at})`;
      const id = yield* addChange("question", 41, "Cents or dollars?");

      yield* outgoing.sendNow(shop, id);

      const [item] = yield* sql<{ comment: number }>`
        SELECT json_extract(metadata, '$.github.question') AS comment FROM inbox_items`;
      assert.strictEqual(item?.comment, github.comments[0]?.id);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the URL of an approval comment on the task and on its report item", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      const id = yield* addChange("approval_comment", 42, "Approved.");
      yield* sql`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, pull_request, approved_again_change)
        VALUES (${shop}, 41, 12, 'ready_for_review', ${at}, 42, ${id})`;
      yield* sql`INSERT INTO inbox_items (kind, repository, workstream_repository, workstream, issue, text, link, time)
        VALUES ('ready for review', ${shop}, ${shop}, 12, 41, 'Ready', '', '2026-10-04T10:00:05Z')`;

      yield* outgoing.sendNow(shop, id);

      const [task] = yield* sql<{ url: string }>`SELECT approved_again_comment AS url FROM tasks`;
      const [item] = yield* sql<{ id: number; link: string }>`
        SELECT id, report_link AS link FROM inbox_items`;
      assert.strictEqual(task?.url, `https://github.test/${shop}/42#c100`);
      assert.strictEqual(item?.link, task?.url);
      assert.deepStrictEqual(yield* Ref.get(published), [item?.id]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("links the URL of a comment that a poll sent before the approval added its item", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      yield* sql`INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at, pull_request, approved_again_comment)
        VALUES (5, ${shop}, 41, 12, 'ready_for_review', ${at}, 42, 'https://github.test/c')`;
      yield* sql`INSERT INTO inbox_items (kind, repository, workstream_repository, workstream, issue, text, link, time)
        VALUES ('ready for review', ${shop}, ${shop}, 12, 41, 'Ready', '', ${at})`;

      yield* outgoing.linkSentApproval(5);
      yield* outgoing.linkSentApproval(5);

      const [item] = yield* sql<{ id: number; link: string }>`
        SELECT id, report_link AS link FROM inbox_items`;
      assert.strictEqual(item?.link, "https://github.test/c");
      assert.deepStrictEqual(yield* Ref.get(published), [item?.id]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no second comment when the newest comment has the same text", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;

      yield* outgoing.postCommentOnce(shop, 60, "Done.\n\n— Lead");
      yield* outgoing.postCommentOnce(shop, 60, "Done.");
      yield* outgoing.postCommentOnce(shop, 60, "Another.");

      const rows = yield* sql<{ text: string }>`SELECT text FROM outgoing_changes ORDER BY id`;
      assert.deepStrictEqual(
        rows.map((row) => row.text),
        ["Done.\n\n— Lead", "Another."],
      );
      assert.strictEqual(github.comments.length, 2);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds a comment again when the newest comment change is refused", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      github.refuseCreate = 1;

      yield* outgoing.postComment(shop, 60, "Done.");
      yield* outgoing.postCommentOnce(shop, 60, "Done.");

      assert.deepStrictEqual(yield* statuses, ["refused", "sent"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives a change with a field of Go to Go, and sends the later changes of a new issue",
    () =>
      Effect.gen(function* () {
        yield* prepare;
        const sql = yield* SqlClient.SqlClient;
        const outgoing = yield* OutgoingChanges;
        yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author) VALUES (9, ${shop}, NULL, 'T', '', 'open', 'alice')`;
        const [create] = yield* sql<{ id: number }>`
        INSERT INTO outgoing_changes (integration, repository, issue, field, status, created_at)
        VALUES ('github', ${shop}, 9, 'create', 'pending', ${at}) RETURNING id`;
        const [title] = yield* sql<{ id: number }>`
        INSERT INTO outgoing_changes (integration, repository, issue, field, status, created_at)
        VALUES ('github', ${shop}, 9, 'title', 'pending', ${at}) RETURNING id`;
        yield* Ref.set(remaining, [create?.id ?? 0]);
        yield* Ref.set(markSent, (id) =>
          sql`UPDATE outgoing_changes SET status = 'sent' WHERE id = ${id}`.pipe(Effect.orDie),
        );

        yield* outgoing.sendNow(shop, create?.id ?? 0);

        assert.deepStrictEqual(yield* Ref.get(sentByGo), [create?.id, title?.id]);
        assert.deepStrictEqual(github.requests, []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("sets awaits_number on a row that keeps no number after its create", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      const outgoing = yield* OutgoingChanges;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author) VALUES (9, ${shop}, NULL, 'T', '', 'open', 'alice')`;
      const [create] = yield* sql<{ id: number }>`
        INSERT INTO outgoing_changes (integration, repository, issue, field, status, created_at)
        VALUES ('github', ${shop}, 9, 'create', 'pending', ${at}) RETURNING id`;

      yield* Ref.set(markSent, (id) =>
        sql`UPDATE outgoing_changes SET status = 'sent' WHERE id = ${id}`.pipe(Effect.orDie),
      );

      yield* outgoing.sendIssueCreateNow(shop, 9, create?.id ?? 0);

      assert.deepStrictEqual(yield* Ref.get(sentByGo), [create?.id]);
      const [row] = yield* sql<{ awaits: number | null }>`
        SELECT json_extract(metadata, '$.mobius.awaits_number') AS awaits FROM issues WHERE id = 9`;
      assert.strictEqual(row?.awaits, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sends the pending changes of one number in order and stops at a pending one", () =>
    Effect.gen(function* () {
      yield* prepare;
      const outgoing = yield* OutgoingChanges;
      const first = yield* addChange("comment", 60, "One.");
      yield* addChange("comment", 60, "Two.");
      yield* addChange("comment", 61, "Other.");
      github.failCreate = 1;

      yield* outgoing.sendPending(shop, 60);
      assert.deepStrictEqual(yield* statuses, ["pending", "pending", "pending"]);

      yield* outgoing.sendPending(shop, 60);

      assert.deepStrictEqual(yield* statuses, ["sent", "sent", "pending"]);
      assert.strictEqual(github.comments[0]?.body, `One.${marker(first)}`);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "adds the label of a setting that the issue lacks as an own write and marks the change sent",
    () =>
      Effect.gen(function* () {
        yield* prepare;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workstreams (id, repository, number, state, title, autopilot)
        VALUES (1, ${shop}, 7, 'open', 'Plans', 1)`;
        github.labels.set(7, []);
        const id = yield* addChange("autopilot", 7, "");

        yield* (yield* OutgoingChanges).sendNow(shop, id);

        assert.deepStrictEqual(github.labels.get(7), ["mobius:autopilot"]);
        assert.deepStrictEqual(yield* statuses, ["sent"]);
        const writes = yield* sql<{ field: string; label: string; change: string }>`
        SELECT field, json_extract(metadata, '$.label') AS label, json_extract(metadata, '$.change') AS change
        FROM own_writes`;
        assert.deepStrictEqual(writes, [
          { field: "autopilot", label: "mobius:autopilot", change: "labeled" },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("writes nothing for a setting label that the issue already has", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title, skills)
        VALUES (1, ${shop}, 7, 'open', 'Plans', 1)`;
      github.labels.set(7, ["mobius:skills"]);
      const id = yield* addChange("skills", 7, "");

      yield* (yield* OutgoingChanges).sendNow(shop, id);

      assert.deepStrictEqual(yield* statuses, ["sent"]);
      assert.strictEqual((yield* sql`SELECT id FROM own_writes`).length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "refuses a setting change of a Workstream with no row and a change of a missing issue",
    () =>
      Effect.gen(function* () {
        yield* prepare;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (1, ${shop}, 8, 'open', 'Plans')`;
        const none = yield* addChange("autopilot", 7, "");
        const gone = yield* addChange("autopilot", 8, "");
        const outgoing = yield* OutgoingChanges;

        yield* outgoing.sendNow(shop, none);
        yield* outgoing.sendNow(shop, gone);

        assert.deepStrictEqual(yield* statuses, ["refused", "refused"]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a change pending and deletes its own write when the label write fails", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title, evergreen)
        VALUES (1, ${shop}, 7, 'open', 'Plans', 1)`;
      github.labels.set(7, []);
      github.failLabel = 1;
      const id = yield* addChange("evergreen", 7, "");

      yield* (yield* OutgoingChanges).sendNow(shop, id);

      assert.deepStrictEqual(yield* statuses, ["refused"]);
      assert.strictEqual((yield* sql`SELECT id FROM own_writes`).length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("removes mobius:ready as an own write and drops it from the labels of the row", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, metadata)
        VALUES (1, ${shop}, 5, 'Task', '', 'open', 'owner', '{"github":{"labels":["mobius:ready","bug"]}}')`;
      github.labels.set(5, ["mobius:ready", "bug"]);
      const id = yield* addChange("start", 5, "");

      yield* (yield* OutgoingChanges).sendNow(shop, id);

      assert.deepStrictEqual(github.labels.get(5), ["bug"]);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
      const [row] = yield* sql<{ labels: string }>`
        SELECT json_extract(metadata, '$.github.labels') AS labels FROM issues WHERE id = 1`;
      assert.strictEqual(row?.labels, '["bug"]');
      const [write] = yield* sql<{ change: string }>`
        SELECT json_extract(metadata, '$.change') AS change FROM own_writes`;
      assert.strictEqual(write?.change, "unlabeled");
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes mobius:triage from issues.triage and copies the label to the row", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, triage, metadata)
        VALUES (1, ${shop}, 5, 'Task', '', 'open', 'owner', 1, '{"github":{"labels":["bug"]}}')`;
      github.labels.set(5, ["bug"]);
      const id = yield* addChange("triage", 5, "");

      yield* (yield* OutgoingChanges).sendNow(shop, id);

      assert.deepStrictEqual(github.labels.get(5), ["bug", "mobius:triage"]);
      assert.deepStrictEqual(yield* statuses, ["sent"]);
      const [row] = yield* sql<{ labels: string }>`
        SELECT json_extract(metadata, '$.github.labels') AS labels FROM issues WHERE id = 1`;
      assert.strictEqual(row?.labels, '["bug","mobius:triage"]');
    }).pipe(Effect.provide(services)),
  );

  it.effect("leaves the labels of the row when the triage send changes nothing", () =>
    Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, triage, metadata)
        VALUES (1, ${shop}, 5, 'Task', '', 'open', 'owner', 0, '{"github":{"labels":["bug"]}}')`;
      github.labels.set(5, ["bug"]);
      const id = yield* addChange("triage", 5, "");

      yield* (yield* OutgoingChanges).sendNow(shop, id);

      assert.deepStrictEqual(yield* statuses, ["sent"]);
      assert.strictEqual((yield* sql`SELECT count FROM label_changes`).length, 0);
    }).pipe(Effect.provide(services)),
  );
});
