import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { CoordinatorAsk } from "../src/CoordinatorAsk.ts";
import { GoNotFound, GoNotices } from "../src/GoNotices.ts";
import { Inbox } from "../src/Inbox.ts";
import { inboxItem } from "./inboxKit.ts";
import { GoSocketError } from "../src/GoSocket.ts";
import { MissingWorkstreams } from "../src/MissingWorkstreams.ts";
import { OpenRequests } from "../src/OpenRequests.ts";
import { StopNotices } from "../src/StopNotices.ts";
import { Withdraw } from "../src/Withdraw.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

const calls = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const sent: Array<Sent> = [];
const added = Ref.makeUnsafe<ReadonlyArray<Parameters<Inbox["Service"]["add"]>[0]>>([]);
const open = Ref.makeUnsafe<ReadonlyArray<{ id: number; organization: string; title: string }>>([]);
const questions = Ref.makeUnsafe<ReadonlyArray<Parameters<Inbox["Service"]["addQuestion"]>[0]>>([]);
const hasMaintenance = Ref.makeUnsafe(false);
const commentFails = Ref.makeUnsafe<"no" | "down" | "gone">("no");
const actionWithdrawn = Ref.makeUnsafe(true);
let checkRuns: ReadonlyArray<object> = [];

const jsonResponse = (body: object) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(url)).pathname;
  const method = init?.method ?? "GET";
  sent.push({ method, path, body: String(init?.body ?? "") });
  if (path.endsWith("/pulls/9")) {
    return jsonResponse({ head: { sha: "head9" } });
  }
  if (path.endsWith("/check-runs") && method === "GET") {
    return jsonResponse({ check_runs: checkRuns });
  }
  return jsonResponse({});
};

const repository = (fullName: string): Repository => {
  const [owner = "", name = ""] = fullName.split("/");
  return {
    fullName,
    owner,
    name,
    defaultBranch: "main",
    cloneUrl: "",
    appId: 1,
    appSlug: "mobius",
    octokit: new Octokit({ request: { fetch: fakeFetch } }),
    token: () => Effect.succeed(""),
    readToken: () => Effect.succeed(""),
  };
};

const record = (call: string) => Ref.update(calls, (all) => [...all, call]);

const inbox = Layer.mock(Inbox)({
  openOfKind: () => Ref.get(open).pipe(Effect.map((all) => all.map((item) => inboxItem(item)))),
  add: (item) =>
    Ref.update(added, (all) => [...all, item]).pipe(
      Effect.andThen(record(`add ${item.kind}`)),
      Effect.as(inboxItem(item)),
    ),
  dismiss: (id) => record(`dismiss ${id}`),
  dismissIssueItems: (repo, issue, kinds) => record(`dismiss ${kinds.join(",")} ${repo}#${issue}`),
  addQuestion: (question) =>
    Ref.update(questions, (all) => [...all, question]).pipe(
      Effect.andThen(record(`add question ${question.title}`)),
      Effect.as(inboxItem({ id: 42, ...question })),
    ),
  withdrawQuestion: (id) => record(`withdraw question ${id}`),
});

const go = Layer.mock(GoNotices)({
  addStopEvent: (event) => record(`event ${event.kind} ${event.text}`),
  postComment: (repo, number, text) =>
    Ref.get(commentFails).pipe(
      Effect.flatMap((fails) =>
        fails === "no"
          ? Effect.void
          : Effect.fail(
              fails === "gone"
                ? new GoNotFound({ message: "gone" })
                : new GoSocketError({ message: "down" }),
            ),
      ),
      Effect.andThen(record(`comment ${repo}#${number} ${text}`)),
    ),
  hasMaintenance: () => Ref.get(hasMaintenance),
  withdrawAction: (id) =>
    record(`withdraw action ${id}`).pipe(Effect.andThen(Ref.get(actionWithdrawn))),
});

const github = Layer.mock(GitHub)({
  repositories: () => Effect.succeed([repository(shop), repository("beta/garden")]),
  repository: (fullName) =>
    fullName === shop
      ? Effect.succeed(repository(fullName))
      : Effect.fail(new UnknownRepository({ fullName })),
});

const services = Layer.mergeAll(
  StopNotices.layer,
  MissingWorkstreams.layer,
  OpenRequests.layer,
  Withdraw.layer,
  CoordinatorAsk.layer,
).pipe(
  Layer.provide([go, inbox, github]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of [
    "stop_notices",
    "tasks",
    "inbox_items",
    "pending_actions",
    "lead_events",
    "workstreams",
    "missing_workstream_dismissals",
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* Ref.set(calls, []);
  sent.length = 0;
  yield* Ref.set(added, []);
  yield* Ref.set(questions, []);
  yield* Ref.set(open, []);
  yield* Ref.set(hasMaintenance, false);
  yield* Ref.set(commentFails, "no");
  yield* Ref.set(actionWithdrawn, true);
  checkRuns = [];
});

const addItem = (
  sql: SqlClient.SqlClient,
  item: {
    id: number;
    kind: string;
    organization?: string;
    repository?: string;
    workstreamRepository?: string;
    workstream?: number;
    issue?: number;
    title?: string;
    text?: string;
    time?: string;
    dismissed?: boolean;
  },
) =>
  sql`INSERT INTO inbox_items (id, kind, organization, repository, workstream_repository, workstream, issue,
      title, text, link, time, dismissed_at)
    VALUES (${item.id}, ${item.kind}, ${item.organization ?? "acme"}, ${item.repository ?? ""},
      ${item.workstreamRepository ?? ""}, ${item.workstream ?? 0}, ${item.issue ?? 0},
      ${item.title ?? ""}, ${item.text ?? ""}, '', ${item.time ?? "2026-12-01T10:30:00.123456789Z"},
      ${item.dismissed === true ? "2026-12-02T00:00:00Z" : null})`;

const addAction = (
  sql: SqlClient.SqlClient,
  id: number,
  item: number,
  role: string,
  tool: string,
) =>
  sql`INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments,
      state, time, inbox_item)
    VALUES (${id}, 'acme', ${role === "lead" ? shop : ""}, ${role === "lead" ? 20 : 0}, 0, ${role},
      ${tool}, '{}', 'pending', '2026-12-01T10:30:00Z', ${item})`;

const addWorkstream = (sql: SqlClient.SqlClient, number: number, flags: string) =>
  sql.unsafe(
    `INSERT INTO workstreams (repository, number, state, ${flags}) VALUES ('${shop}', ${number}, 'open', 1)`,
  );

const openItem = (kind: string) => ({ id: 1, organization: "acme", title: kind });

const noticeColumns = (task: number, check: string, create: boolean) =>
  `INSERT INTO stop_notices (task, title, reason, text, output, next, lead_text, check_title,
     check_summary, check_create, created_at, lead_kind)
   VALUES (${task}, 'Fix the footer', 'Stopped', 'The task stopped.', 'The output.', 'Resume it.',
     'Task stopped.', '${check}', 'The summary.', ${create ? 1 : 0}, '2026-12-01T10:00:00Z', 'stop')`;

const addTask = (sql: SqlClient.SqlClient, id: number, state: string, extra = "") =>
  sql.unsafe(
    `INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at, workstream_repository ${extra === "" ? "" : ", pull_request"})
     VALUES (${id}, '${shop}', 41, 20, '${state}', '', '${shop}' ${extra === "" ? "" : `, ${extra}`})`,
  );

const remaining = (sql: SqlClient.SqlClient) =>
  sql<{ count: number }>`SELECT count(*) AS count FROM stop_notices`.pipe(
    Effect.map((rows) => rows[0]?.count),
  );

describe("the open requests", () => {
  it.effect("list the questions and the actions of the Coordinator in the order of their ids", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "question", title: "Which unit?" });
      yield* addItem(sql, { id: 3, kind: "approval", title: "Message to the Lead of #12" });
      yield* addItem(sql, { id: 4, kind: "question", title: "Old", dismissed: true });
      yield* addItem(sql, { id: 5, kind: "approval", title: "Lead", repository: shop });
      yield* addAction(sql, 1, 3, "coordinator", "message_lead");
      yield* addAction(sql, 2, 5, "lead", "message_lead");

      const section = yield* (yield* OpenRequests).section({
        organization: "acme",
        repository: "",
        workstream: 0,
      });

      assert.strictEqual(
        section,
        "# Open requests\n\n- 1 question (2026-12-01 10:30 UTC): Which unit?\n- 3 action message_lead (2026-12-01 10:30 UTC): Message to the Lead of #12\n\n",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("name the repository of a question of the Lead only when it is another one", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const lead = { workstreamRepository: shop, workstream: 20 };
      yield* addItem(sql, { id: 1, kind: "question", repository: shop, issue: 12, ...lead });
      yield* addItem(sql, { id: 2, kind: "question", repository: "acme/b", issue: 3, ...lead });
      yield* addItem(sql, {
        id: 3,
        kind: "question",
        repository: shop,
        issue: 4,
        workstream: 21,
        workstreamRepository: shop,
      });

      const section = yield* (yield* OpenRequests).section({
        organization: "acme",
        repository: shop,
        workstream: 20,
      });

      assert.include(section, "- 1 question on #12 (");
      assert.include(section, "- 2 question on acme/b#3 (");
      assert.notInclude(section, "- 3 ");
    }).pipe(Effect.provide(services)),
  );

  it.effect("say that there is no open request", () =>
    Effect.gen(function* () {
      yield* reset;

      const section = yield* (yield* OpenRequests).section({
        organization: "acme",
        repository: "",
        workstream: 0,
      });

      assert.strictEqual(section, "# Open requests\n\nYou have no open request.\n\n");
    }).pipe(Effect.provide(services)),
  );
});

describe("the withdraw", () => {
  const coordinator = { lead: false, organization: "acme", repository: "", workstream: 0 };
  const lead = { lead: true, organization: "acme", repository: shop, workstream: 20 };

  it.effect("withdraws a question of the Coordinator", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "question" });

      const answer = yield* (yield* Withdraw).withdraw(coordinator, 1);

      assert.deepStrictEqual(answer, { text: "The request is withdrawn.", refused: "" });
      assert.deepStrictEqual(yield* Ref.get(calls), ["withdraw question 1"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "refuses a request that does not exist, that is closed or that is of another agent",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addItem(sql, { id: 1, kind: "question", dismissed: true });
        yield* addItem(sql, { id: 2, kind: "question", organization: "beta" });
        yield* addItem(sql, { id: 3, kind: "approval" });
        yield* addAction(sql, 1, 3, "lead", "message_lead");
        const withdraw = yield* Withdraw;

        for (const id of [1, 2, 3, 9]) {
          const refusal = yield* withdraw.withdraw(coordinator, id);
          assert.deepStrictEqual(refusal, {
            text: "",
            refused: `You have no open request with the ID ${id}.`,
          });
        }
        assert.deepStrictEqual(yield* Ref.get(calls), []);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "refuses a question of the Lead on GitHub, and the question of another Workstream",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addItem(sql, {
          id: 1,
          kind: "question",
          repository: shop,
          issue: 12,
          workstreamRepository: shop,
          workstream: 20,
        });
        yield* addItem(sql, {
          id: 2,
          kind: "question",
          repository: shop,
          issue: 13,
          workstreamRepository: shop,
          workstream: 21,
        });
        const withdraw = yield* Withdraw;

        assert.strictEqual(
          (yield* withdraw.withdraw(lead, 1)).refused,
          "Close a question on GitHub with close_question.",
        );
        assert.strictEqual(
          (yield* withdraw.withdraw(lead, 2)).refused,
          "You have no open request with the ID 2.",
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("withdraws the action of the Lead, and refuses it when it runs or is decided", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "approval", repository: shop });
      yield* addAction(sql, 7, 1, "lead", "message_lead");
      const withdraw = yield* Withdraw;

      assert.strictEqual((yield* withdraw.withdraw(lead, 1)).text, "The request is withdrawn.");
      yield* Ref.set(actionWithdrawn, false);
      assert.strictEqual(
        (yield* withdraw.withdraw(lead, 1)).refused,
        "The action runs now or the Owner decided it. Withdraw changes nothing.",
      );
      assert.deepStrictEqual(yield* Ref.get(calls), ["withdraw action 7", "withdraw action 7"]);
    }).pipe(Effect.provide(services)),
  );
});

describe("the missing Workstreams", () => {
  it.effect(
    "add one item of each kind for an organization with a Workstream and none of them",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addWorkstream(sql, 1, "autopilot");

        yield* (yield* MissingWorkstreams).sync(["acme", "beta"], false);

        assert.deepStrictEqual(yield* Ref.get(calls), [
          "add missing maintenance",
          "add missing skills",
        ]);
        const [maintenance, skills] = yield* Ref.get(added);
        assert.strictEqual(maintenance?.title, "Maintenance Workstream is missing");
        assert.strictEqual(maintenance?.organization, "acme");
        assert.strictEqual(skills?.title, "Skills Workstream is missing");
      }).pipe(Effect.provide(services)),
  );

  it.effect("add no item for an organization with no open Workstream", () =>
    Effect.gen(function* () {
      yield* reset;

      yield* (yield* MissingWorkstreams).sync(["acme", "beta"], false);

      assert.deepStrictEqual(yield* Ref.get(calls), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "dismiss the item of a Workstream that exists, keep the item of one that is missing and add no second item",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addWorkstream(sql, 1, "skills");
        yield* Ref.set(hasMaintenance, false);
        yield* Ref.set(open, [openItem("x")]);

        yield* (yield* MissingWorkstreams).sync(["acme", "beta"], false);

        assert.deepStrictEqual(yield* Ref.get(calls), ["dismiss 1"]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("add no item of a kind that the Owner dismissed, also after a check", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql, 1, "autopilot");
      const missing = yield* MissingWorkstreams;
      yield* missing.dismissed("acme", "missing maintenance");

      yield* missing.sync(["acme", "beta"], false);

      assert.deepStrictEqual(yield* Ref.get(calls), ["add missing skills"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("check an organization again with onlyChanged only after its Workstreams changed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addWorkstream(sql, 1, "autopilot");
      const missing = yield* MissingWorkstreams;

      yield* missing.sync(["acme", "beta"], true);
      yield* Ref.set(calls, []);
      yield* missing.sync(["acme", "beta"], true);
      assert.deepStrictEqual(yield* Ref.get(calls), []);

      yield* addWorkstream(sql, 2, "autopilot");
      yield* missing.sync(["acme", "beta"], true);
      assert.notDeepEqual(yield* Ref.get(calls), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("the stop notices", () => {
  it.effect(
    "deliver the item, the event and the comment of a task in needs_human, and delete the notice",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addTask(sql, 1, "needs_human");
        yield* sql.unsafe(noticeColumns(1, "", false));

        yield* (yield* StopNotices).send(shop, 0);

        assert.deepStrictEqual(yield* Ref.get(calls), [
          "add stopped",
          "event stop Task stopped.",
          "comment acme/shop#41 The task stopped.\n\nNext step: Resume it.",
        ]);
        const [item] = yield* Ref.get(added);
        assert.deepStrictEqual(item, {
          kind: "stopped",
          organization: "acme",
          repository: shop,
          workstreamRepository: shop,
          workstream: 20,
          issue: 41,
          pullRequest: 0,
          title: "Fix the footer",
          reason: "Stopped",
          text: "The task stopped.\n\nNext step: Resume it.\n\nThe output.",
          link: "https://github.com/acme/shop/issues/41",
          merging: 0,
          questions: "",
        });
        assert.strictEqual(yield* remaining(sql), 0);
      }).pipe(Effect.provide(services)),
  );

  it.effect("delete the notice of a task that left needs_human and deliver nothing", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "working");
      yield* sql.unsafe(noticeColumns(1, "", false));

      yield* (yield* StopNotices).send(shop, 0);

      assert.deepStrictEqual(yield* Ref.get(calls), []);
      assert.strictEqual(yield* remaining(sql), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("deliver only the notice of the given task", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "needs_human");
      yield* sql.unsafe(noticeColumns(1, "", false));

      yield* (yield* StopNotices).send(shop, 2);

      assert.deepStrictEqual(yield* Ref.get(calls), []);
      assert.strictEqual(yield* remaining(sql), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "keep the notice when the comment fails, and add no second item or event on the retry",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addTask(sql, 1, "needs_human");
        yield* sql.unsafe(noticeColumns(1, "", false));
        const notices = yield* StopNotices;
        yield* Ref.set(commentFails, "down");

        yield* notices.send(shop, 0);

        assert.strictEqual(yield* remaining(sql), 1);
        assert.deepStrictEqual(yield* Ref.get(calls), ["add stopped", "event stop Task stopped."]);
        const [item] = yield* Ref.get(added);
        yield* addItem(sql, {
          id: 1,
          kind: "stopped",
          repository: shop,
          issue: 41,
          text: item?.text ?? "",
          time: "2026-12-01T10:00:05Z",
        });
        yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time, issue_repository, issue)
        VALUES (${shop}, 20, 'stop', 'Task stopped.', '2026-12-01T10:00:06Z', ${shop}, 41)`;
        yield* Ref.set(commentFails, "no");
        yield* Ref.set(calls, []);

        yield* notices.send(shop, 0);

        assert.deepStrictEqual(yield* Ref.get(calls), [
          "comment acme/shop#41 The task stopped.\n\nNext step: Resume it.",
        ]);
        assert.strictEqual(yield* remaining(sql), 0);
      }).pipe(Effect.provide(services)),
  );

  it.effect("delete the notice when the comment gets a 404", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "needs_human");
      yield* sql.unsafe(noticeColumns(1, "", false));
      yield* Ref.set(commentFails, "gone");

      yield* (yield* StopNotices).send(shop, 0);

      assert.strictEqual(yield* remaining(sql), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("dismiss the stopped items of an issue that has an open question", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "needs_human");
      yield* sql.unsafe(noticeColumns(1, "", false));
      yield* addItem(sql, { id: 1, kind: "question", repository: shop, issue: 41 });

      yield* (yield* StopNotices).send(shop, 0);

      assert.include(yield* Ref.get(calls), "dismiss stopped acme/shop#41");
    }).pipe(Effect.provide(services)),
  );

  it.effect("fail the open Mobius check of the head of the pull request", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "needs_human", "9");
      yield* sql.unsafe(noticeColumns(1, "Stopped", false));
      checkRuns = [
        { id: 77, name: "Mobius", status: "in_progress", conclusion: null, output: {} },
        { id: 78, name: "ci", status: "in_progress", conclusion: null, output: {} },
      ];

      yield* (yield* StopNotices).send(shop, 0);

      const writes = sent.filter((request) => request.method !== "GET");
      assert.strictEqual(writes.length, 1);
      assert.strictEqual(writes[0]?.method, "PATCH");
      assert.strictEqual(writes[0]?.path, "/repos/acme/shop/check-runs/77");
      assert.deepStrictEqual(JSON.parse(writes[0]?.body ?? ""), {
        name: "Mobius",
        status: "completed",
        conclusion: "failure",
        output: { title: "Stopped", summary: "The summary." },
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("create a failed check on a head with none only when the notice creates it", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addTask(sql, 1, "needs_human", "9");
      yield* sql.unsafe(noticeColumns(1, "Stopped", false));
      const notices = yield* StopNotices;

      yield* notices.send(shop, 0);
      assert.deepStrictEqual(
        sent.filter((request) => request.method !== "GET"),
        [],
      );

      yield* sql.unsafe(noticeColumns(1, "Stopped", true));
      yield* notices.send(shop, 0);
      const writes = sent.filter((request) => request.method !== "GET");
      assert.strictEqual(writes.length, 1);
      assert.strictEqual(writes[0]?.method, "POST");
      assert.strictEqual(JSON.parse(writes[0]?.body ?? "").head_sha, "head9");

      sent.length = 0;
      checkRuns = [
        {
          id: 80,
          name: "Mobius",
          status: "completed",
          conclusion: "failure",
          output: { title: "Stopped" },
        },
      ];
      yield* sql.unsafe(noticeColumns(1, "Stopped", true));
      yield* notices.send(shop, 0);
      assert.deepStrictEqual(
        sent.filter((request) => request.method !== "GET"),
        [],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("keep the notice of a repository that Mobius does not know", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(
        `INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at) VALUES (1, 'beta/garden', 3, 1, 'needs_human', '')`,
      );
      yield* sql.unsafe(noticeColumns(1, "", false));

      yield* (yield* StopNotices).send("beta/garden", 0);

      assert.deepStrictEqual(yield* Ref.get(calls), []);
      assert.strictEqual(yield* remaining(sql), 1);
    }).pipe(Effect.provide(services)),
  );
});

describe("the ask of the Coordinator", () => {
  const yesNo = [
    { title: "Yes", details: "" },
    { title: "No", details: "Stop." },
  ];

  it.effect("replaces the open question of the organization and names the new one", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addItem(sql, { id: 1, kind: "question" });
      yield* addItem(sql, { id: 2, kind: "question", dismissed: true });
      yield* addItem(sql, { id: 3, kind: "question", organization: "beta" });
      yield* addItem(sql, { id: 4, kind: "question", repository: shop, issue: 12 });
      yield* addItem(sql, { id: 5, kind: "approval" });

      const answer = yield* (yield* CoordinatorAsk).ask({
        organization: "acme",
        text: "Two choices.",
        questions: [{ text: "Go on?\nReally?", multiple: true, options: yesNo }],
      });

      assert.deepStrictEqual(answer, {
        text: 'The question waits for the Owner. Its tray row is "Go on?". In the chat, name the question by these words. Its ID is 42, only for withdraw. The answer arrives later as a chat message.',
        refused: "",
      });
      assert.deepStrictEqual(yield* Ref.get(calls), ["dismiss 1", "add question Go on?"]);
      assert.deepStrictEqual(yield* Ref.get(questions), [
        {
          kind: "question",
          organization: "acme",
          repository: "",
          workstreamRepository: "",
          workstream: 0,
          issue: 0,
          pullRequest: 0,
          link: "",
          merging: 0,
          title: "Go on?",
          reason: "The Coordinator asks a question",
          text: "Two choices.",
          questions:
            '[{"text":"Go on?\\nReally?","multiple":true,"options":[{"title":"Yes","details":""},{"title":"No","details":"Stop."}]}]',
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("takes the first line of the text for a question with no questions", () =>
    Effect.gen(function* () {
      yield* reset;

      yield* (yield* CoordinatorAsk).ask({
        organization: "acme",
        text: "  First line.\nMore text.",
        questions: [],
      });

      const [question] = yield* Ref.get(questions);
      assert.strictEqual(question?.title, "First line.");
      assert.strictEqual(question?.questions, "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an empty text, an empty question, one option and an empty option title", () =>
    Effect.gen(function* () {
      yield* reset;
      const coordinator = yield* CoordinatorAsk;
      const ask = (text: string, question: { text: string; options: typeof yesNo }) =>
        coordinator.ask({
          organization: "acme",
          text,
          questions: [{ ...question, multiple: false }],
        });

      assert.strictEqual(
        (yield* coordinator.ask({ organization: "acme", text: " ", questions: [] })).refused,
        "text must not be empty.",
      );
      assert.strictEqual(
        (yield* ask("Text.", { text: " ", options: yesNo })).refused,
        "The text of a question must not be empty.",
      );
      assert.strictEqual(
        (yield* ask("Text.", { text: "Q?", options: [{ title: "Yes", details: "" }] })).refused,
        "A question needs 2 options or more.",
      );
      assert.strictEqual(
        (yield* ask("Text.", {
          text: "Q?",
          options: [
            { title: "Yes", details: "" },
            { title: " ", details: "" },
          ],
        })).refused,
        "The title of an option must not be empty.",
      );
      assert.deepStrictEqual(yield* Ref.get(calls), []);
    }).pipe(Effect.provide(services)),
  );
});
