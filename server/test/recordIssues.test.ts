import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { AddToCreate } from "../src/api/IssueCreate.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { OutgoingChanges } from "../src/OutgoingChanges.ts";
import { IssueCreate } from "../src/IssueCreate.ts";
import { RecordIssues } from "../src/RecordIssues.ts";
import { testDatabase } from "./testDatabase.ts";

const repository: Repository = {
  fullName: "owner/shop",
  owner: "owner",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit(),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const added = Ref.makeUnsafe<ReadonlyArray<typeof AddToCreate.Type>>([]);
const sent = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const issueRepository = Ref.makeUnsafe({ repository: "owner/plans", refusal: "" });

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = RecordIssues.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoSocket)({
      issueRepository: () => Ref.get(issueRepository),
    }),
    Layer.mock(OutgoingChanges)({
      sendNow: (name, id) =>
        Ref.update(sent, (all) => [...all, `${name}#${id}`]).pipe(Effect.asVoid),
    }),
    Layer.mock(IssueCreate)({
      addToCreate: (request) =>
        Ref.update(added, (all) => [...all, request]).pipe(Effect.as({ issueId: 3, createId: 9 })),
    }),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM workstreams`;
  yield* Ref.set(added, []);
  yield* Ref.set(sent, []);
  yield* Ref.set(issueRepository, { repository: "owner/plans", refusal: "" });
});

const addWorkstream = (number: number, maintenance: boolean, state = "open") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO workstreams (repository, number, state, title, maintenance)
      VALUES ('owner/plans', ${number}, ${state}, 'W', ${maintenance ? 1 : 0})`;
  });

const request = {
  repository: "owner/shop",
  title: "Fix the failed workflow",
  body: "body",
  start: true,
  kind: "ci_break",
  id: 4,
} as const;

describe("RecordIssues", () => {
  it.effect("gives the open maintenance Workstream with the lowest number", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addWorkstream(8, true);
      yield* addWorkstream(6, true, "closed");
      yield* addWorkstream(7, true);
      yield* addWorkstream(5, false);
      const records = yield* RecordIssues;

      assert.deepStrictEqual(yield* records.maintenance("owner"), {
        repository: "owner/plans",
        number: 7,
        refusal: "",
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the refusal when Mobius finds no issue repository", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* Ref.set(issueRepository, { repository: "", refusal: "Mobius needs the repository." });
      const records = yield* RecordIssues;

      assert.deepStrictEqual(yield* records.maintenance("owner"), {
        repository: "",
        number: 0,
        refusal: "Mobius needs the repository.",
      });
      assert.strictEqual(yield* records.create(request), "refused");
      assert.deepStrictEqual(yield* Ref.get(added), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates no issue when the organization has no open maintenance Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addWorkstream(5, false);
      const records = yield* RecordIssues;

      assert.strictEqual(yield* records.create(request), "no-workstream");
      assert.deepStrictEqual(yield* Ref.get(added), []);
      assert.deepStrictEqual(yield* Ref.get(sent), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "adds the row of the record below the maintenance Workstream and sends its create",
    () =>
      Effect.gen(function* () {
        yield* reset;
        yield* addWorkstream(7, true);
        const records = yield* RecordIssues;

        assert.strictEqual(yield* records.create(request), "created");

        assert.deepStrictEqual(yield* Ref.get(added), [
          {
            repository: "owner/shop",
            author: "mobius[bot]",
            workstreamRepository: "owner/plans",
            workstream: 7,
            title: "Fix the failed workflow",
            body: "body",
            mark: "",
            blockers: [],
            labels: [],
            curator: false,
            start: true,
            record: { kind: "ci_break", id: 4 },
          },
        ]);
        assert.deepStrictEqual(yield* Ref.get(sent), ["owner/shop#9"]);
      }).pipe(Effect.provide(services)),
  );
});
