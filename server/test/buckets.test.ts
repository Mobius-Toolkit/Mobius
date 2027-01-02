import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Buckets } from "../src/Buckets.ts";
import { CopyState } from "../src/CopyState.ts";
import { GitHub } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IncomingEvents } from "../src/IncomingEvents.ts";
import { type FakeSubIssues, makeFakeSubIssues } from "./FakeSubIssues.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const garden = "acme/garden";
const directSubIssuesTarget = 30;
const maxBucketMoves = 100;

let fake: FakeSubIssues = makeFakeSubIssues("mobius");
const publishes = Effect.runSync(Ref.make(0));

const services = Buckets.layer.pipe(
  Layer.provide([
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(publishes, (count) => count + 1) }),
    Layer.mock(CopyState)({ isCopied: () => Effect.succeed(true) }),
    Layer.mock(GitHub)({ repository: (name) => Effect.succeed(fake.repositoryOf(name)) }),
    IncomingEvents.layer,
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    github: Schema.optional(
      Schema.Struct({
        buckets: Schema.optional(
          Schema.Array(
            Schema.Struct({
              number: Schema.optional(Schema.Int),
              state: Schema.String,
              title: Schema.String,
              pending: Schema.optional(Schema.Boolean),
              marker: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  }),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const table of ["own_writes", "issues", "workstreams"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  fake = makeFakeSubIssues("mobius");
  yield* Ref.set(publishes, 0);
});

// sync writes the copy of the trees that the poll keeps: the rows of the Workstreams, their buckets and the issues below
// them. A bucket entry that no sub-issue of its Workstream shows stays as it is, because it is pending.
const sync = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const workstreams = fake
    .all()
    .filter((issue) => issue.repository === shop && issue.labels.includes("mobius:workstream"));
  for (const workstream of workstreams) {
    const [stored] = yield* sql<{ metadata: string }>`
      SELECT metadata FROM workstreams WHERE repository = ${shop} AND number = ${workstream.number}`;
    const entries = [
      ...((yield* Schema.decodeEffect(Metadata)(stored?.metadata ?? "{}")).github?.buckets ?? []),
    ];
    const nested: Array<{ number: number; state: string }> = [];
    const rows: Array<{
      id: number;
      repository: string;
      number: number;
      title: string;
      labels: Array<string>;
      state: string;
      bucket: number | null;
    }> = [];
    for (const key of workstream.subIssues) {
      const child = fake.all().find((issue) => fake.key(issue.repository, issue.number) === key);
      if (child === undefined) {
        continue;
      }
      if (child.labels.includes("mobius:workstream")) {
        nested.push({ number: child.number, state: child.state });
        continue;
      }
      if (!child.labels.includes("mobius:bucket")) {
        rows.push({ ...child, bucket: null });
        continue;
      }
      const index = entries.findIndex((entry) => entry.number === child.number);
      const entry = { number: child.number, state: child.state, title: child.title };
      if (index < 0) {
        entries.push(entry);
      } else {
        entries[index] = { ...entries[index], ...entry };
      }
      for (const sub of child.subIssues) {
        const found = fake.all().find((issue) => fake.key(issue.repository, issue.number) === sub);
        if (found !== undefined) {
          rows.push({ ...found, bucket: child.number });
        }
      }
    }
    const metadata = JSON.stringify({ github: { buckets: entries, nested } });
    yield* sql`
      INSERT INTO workstreams (id, repository, number, state, title, metadata)
      VALUES (${workstream.id}, ${shop}, ${workstream.number}, 'open', ${workstream.title}, ${metadata})
      ON CONFLICT (id) DO UPDATE SET metadata = excluded.metadata`;
    yield* sql`DELETE FROM issues WHERE workstream = ${workstream.id}`;
    for (const row of rows) {
      const github = JSON.stringify({
        github: {
          id: row.id,
          labels: row.labels,
          ...(row.bucket === null ? {} : { bucket: row.bucket }),
        },
      });
      yield* sql`
        INSERT INTO issues (id, repository, number, title, body, state, author, workstream, parent, metadata)
        VALUES (${row.id}, ${row.repository}, ${row.number}, ${row.title}, '', ${row.state}, 'owner',
                ${workstream.id}, NULL, ${github})`;
    }
  }
});

// poll copies the trees and then fills the buckets, as one poll of the repository does.
const poll = Effect.gen(function* () {
  yield* sync;
  yield* (yield* Buckets).fill(shop);
});

const pollUntil = Effect.fn("buckets.pollUntil")(function* (done: () => boolean) {
  for (let count = 0; count < 10 && !done(); count++) {
    yield* poll;
  }
  assert.isTrue(done(), "the polls did not reach the state");
});

const thirtyDirect = () => fake.subIssueNumbers(shop, 12).length === directSubIssuesTarget;

const addSubIssues = (parent: number, first: number, last: number, closedUntil: number) => {
  for (let number = first; number <= last; number++) {
    fake.add(shop, number, `Task ${number}`);
    fake.addSubIssue(fake.issue(shop, parent), fake.issue(shop, number));
    if (number < closedUntil) {
      fake.close(shop, number);
    }
  }
};

const addBucket = (number: number, title: string, closed: boolean) => {
  fake.add(shop, number, title);
  fake.label(shop, number, "mobius:bucket");
  fake.addSubIssue(fake.issue(shop, 12), fake.issue(shop, number));
  if (closed) {
    fake.close(shop, number);
  }
};

const addWorkstream = (number = 12, title = "Integrate loyalty plans") => {
  fake.add(shop, number, title);
  fake.label(shop, number, "mobius:workstream");
};

const numbers = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);

const bucketEntries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ entries: string }>`
    SELECT coalesce(group_concat(json_extract(b.value, '$.number') || ':' || json_extract(b.value, '$.state') || ':' || coalesce(json_extract(b.value, '$.pending'), 0), ','), '') AS entries
    FROM (SELECT value FROM workstreams, json_each(metadata, '$.github.buckets')
          WHERE repository = ${shop} AND number = 12 ORDER BY json_extract(value, '$.number')) b`;
  return row?.entries;
});

const state = (number: number) => fake.issue(shop, number).state;

const adds = () =>
  fake.requests.filter(
    (request) => request.method === "POST" && request.path.endsWith("/sub_issues"),
  ).length;

describe("fill", () => {
  it.live(
    "gives a Workstream with too many sub-issues a bucket for the closed issues and a bucket for the oldest open issues",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 110);

        yield* pollUntil(thirtyDirect);

        assert.deepStrictEqual(fake.subIssueNumbers(shop, 12), [...numbers(123, 150), 151, 152]);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), numbers(100, 109));
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 152), numbers(110, 122));
        const closed = fake.issue(shop, 151);
        assert.strictEqual(closed.state, "closed");
        assert.strictEqual(closed.stateReason, "completed");
        assert.strictEqual(closed.title, "Bucket 1 of #12");
        assert.include(closed.body, "Workstream #12");
        assert.deepStrictEqual(closed.labels, ["mobius:bucket"]);
        const open = fake.issue(shop, 152);
        assert.strictEqual(open.state, "open");
        assert.strictEqual(open.title, "Bucket 2 of #12");
        assert.deepStrictEqual(open.labels, ["mobius:bucket"]);
        assert.isAbove(yield* Ref.get(publishes), 0);
      }).pipe(Effect.provide(services)),
  );

  it.live("gives a Workstream with fifty sub-issues no bucket until it gets the fifty-first", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addSubIssues(12, 100, 149, 110);

      yield* poll;
      yield* poll;

      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method !== "GET"),
        [],
      );
      assert.strictEqual(fake.subIssueNumbers(shop, 12).length, 50);
      assert.isFalse(fake.has(shop, 151));

      fake.add(shop, 150, "Task 150");
      fake.addSubIssue(fake.issue(shop, 12), fake.issue(shop, 150));

      yield* pollUntil(thirtyDirect);
      assert.isTrue(fake.has(shop, 151));
    }).pipe(Effect.provide(services)),
  );

  it.live("gives a full closed bucket a second closed bucket", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addSubIssues(12, 100, 149, 105);
      addBucket(41, "Bucket 1 of #12", true);
      addSubIssues(41, 200, 299, 300);

      yield* pollUntil(thirtyDirect);

      assert.deepStrictEqual(fake.subIssueNumbers(shop, 300), numbers(100, 104));
      assert.strictEqual(fake.subIssueNumbers(shop, 41).length, 100);
      assert.strictEqual(state(300), "closed");
      assert.strictEqual(fake.issue(shop, 300).title, "Bucket 2 of #12");
    }).pipe(Effect.provide(services)),
  );

  it.live("fills a closed bucket with room with the closed issues and makes no closed bucket", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addSubIssues(12, 100, 149, 105);
      addBucket(41, "Bucket 1 of #12", true);
      addSubIssues(41, 200, 294, 300);

      yield* pollUntil(thirtyDirect);

      const below = fake.subIssueNumbers(shop, 41);
      assert.strictEqual(below.length, 100);
      assert.include(below, 100);
      assert.include(below, 104);
      assert.strictEqual(state(295), "open");
      assert.isFalse(fake.has(shop, 296));
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "moves a closed issue of an open bucket into a closed bucket and closes an empty open bucket",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addBucket(41, "Bucket 1 of #12", false);
        addSubIssues(41, 50, 51, 0);
        fake.close(shop, 51);
        addBucket(42, "Bucket 2 of #12", false);
        addBucket(43, "Bucket 3 of #12", true);

        yield* pollUntil(
          () => state(42) === "closed" && fake.subIssueNumbers(shop, 43).length === 1,
        );

        assert.strictEqual(fake.issue(shop, 42).stateReason, "completed");
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 43), [51]);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 41), [50]);
        assert.strictEqual(state(41), "open");
        assert.isFalse(fake.has(shop, 44));
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "makes no second bucket after a failed add of a new bucket and finishes it in the next poll",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 100);
        fake.failedAdds.add(fake.key(shop, 12));

        yield* poll;

        assert.isTrue(fake.has(shop, 151));
        assert.isFalse(fake.has(shop, 152));
        assert.strictEqual(fake.subIssueNumbers(shop, 12).length, 51);

        fake.failedAdds.delete(fake.key(shop, 12));

        yield* pollUntil(thirtyDirect);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), numbers(100, 121));
        assert.isFalse(fake.has(shop, 152));
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "makes no second bucket after a failed close of a new closed bucket and finishes it in the next poll",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 101);
        fake.failedCloses.add(fake.key(shop, 151));

        yield* poll;

        assert.isTrue(fake.has(shop, 151));
        assert.isFalse(fake.has(shop, 152));
        assert.strictEqual(fake.subIssueNumbers(shop, 12).length, 51);

        fake.failedCloses.delete(fake.key(shop, 151));

        yield* pollUntil(thirtyDirect);
        assert.strictEqual(state(151), "closed");
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), [100]);
        assert.isFalse(fake.has(shop, 153));
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "deletes the entry of a bucket issue that GitHub no longer has and moves the sub-issues in the next poll",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 100);
        fake.failedAdds.add(fake.key(shop, 12));
        yield* poll;
        assert.isTrue(fake.has(shop, 151));

        fake.goneIssues.add(fake.key(shop, 151));
        yield* poll;
        assert.isTrue(fake.has(shop, 152));
        fake.failedAdds.delete(fake.key(shop, 12));

        yield* pollUntil(thirtyDirect);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 152), numbers(100, 121));
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "gives a Workstream with one hundred direct sub-issues and no bucket a closed bucket that takes the closed issues",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 199, 150);

        yield* pollUntil(thirtyDirect);

        assert.deepStrictEqual(fake.subIssueNumbers(shop, 200), numbers(100, 149));
        assert.strictEqual(state(200), "closed");
        assert.deepStrictEqual(fake.issue(shop, 200).labels, ["mobius:bucket"]);
        const direct = fake.subIssueNumbers(shop, 12);
        assert.include(direct, 200);
        assert.include(direct, 201);
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "leaves each open issue in place when GitHub refuses the adds below an open bucket, and makes no new bucket",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 100);
        fake.state.refuseOpenBucketAdds = true;

        yield* poll;
        yield* poll;

        assert.strictEqual(state(151), "open");
        assert.isFalse(fake.has(shop, 152));
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), []);

        fake.state.refuseOpenBucketAdds = false;

        yield* pollUntil(thirtyDirect);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), numbers(100, 121));
        assert.isFalse(fake.has(shop, 152));
      }).pipe(Effect.provide(services)),
  );

  it.live("counts refused adds toward the limit of moves of a poll", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addWorkstream(13, "Second Workstream");
      addSubIssues(12, 100, 189, 100);
      addSubIssues(13, 300, 389, 300);
      fake.state.refuseOpenBucketAdds = true;

      yield* poll;
      assert.isAtMost(adds(), maxBucketMoves);
      const first = adds();
      yield* poll;
      assert.isAtMost(adds() - first, maxBucketMoves);
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "stops the refused moves below a new bucket of a full Workstream at the limit of moves of a poll",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addWorkstream(13, "Second Workstream");
        addSubIssues(12, 100, 189, 100);
        addSubIssues(13, 300, 399, 300);
        fake.state.refuseOpenBucketAdds = true;

        yield* poll;
        assert.isAtMost(adds(), maxBucketMoves + 1);
        const first = adds();
        yield* poll;
        assert.isAtMost(adds() - first, maxBucketMoves + 1);
      }).pipe(Effect.provide(services)),
  );

  it.live(
    "stores the buckets in the metadata of the Workstream and an own write for each call",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        addWorkstream();
        addSubIssues(12, 100, 150, 110);

        yield* pollUntil(thirtyDirect);

        assert.strictEqual(yield* bucketEntries, "151:closed:0,152:open:0");
        const [moved] = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM issues
        WHERE repository = ${shop} AND number BETWEEN 100 AND 109 AND json_extract(metadata, '$.github.bucket') = 151`;
        assert.strictEqual(moved?.count, 10);
        const writes = yield* sql<{ number: number; change: string }>`
        SELECT number, json_extract(metadata, '$.change') AS change FROM own_writes
        WHERE number IN (151, 152) AND field = 'bucket' ORDER BY id`;
        assert.deepStrictEqual(writes, [
          { number: 151, change: "labeled" },
          { number: 151, change: "closed" },
          { number: 151, change: "added" },
          { number: 152, change: "labeled" },
          { number: 152, change: "added" },
        ]);
        const [added] = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM own_writes WHERE field = 'bucket' AND json_extract(metadata, '$.change') = 'added'`;
        assert.strictEqual(added?.count, 25);
      }).pipe(Effect.provide(services)),
  );

  it.live("makes no second bucket when the create answers 500 after GitHub made the bucket", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addSubIssues(12, 100, 150, 100);
      fake.state.lostCreateAnswers = 1;

      yield* pollUntil(thirtyDirect);
      yield* poll;

      assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), numbers(100, 121));
      assert.isFalse(fake.has(shop, 152));
      assert.strictEqual(yield* bucketEntries, "151:open:0");
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "keeps a closed bucket pending until GitHub links it, and then makes no second closed bucket",
    () =>
      Effect.gen(function* () {
        yield* reset;
        addWorkstream();
        addSubIssues(12, 100, 150, 101);
        fake.failedAdds.add(fake.key(shop, 12));

        yield* poll;

        assert.strictEqual(state(151), "closed");
        assert.isFalse(fake.has(shop, 152));
        assert.strictEqual(yield* bucketEntries, "151:closed:1");

        fake.failedAdds.delete(fake.key(shop, 12));

        yield* pollUntil(thirtyDirect);
        assert.deepStrictEqual(fake.subIssueNumbers(shop, 151), [100]);
        assert.isFalse(fake.has(shop, 153));
      }).pipe(Effect.provide(services)),
  );

  it.live("counts a nested Workstream as a direct sub-issue", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addSubIssues(12, 100, 148, 0);
      addWorkstream(20, "Billing");
      fake.addSubIssue(fake.issue(shop, 12), fake.issue(shop, 20));

      yield* poll;

      assert.strictEqual(fake.subIssueNumbers(shop, 12).length, 50);
      assert.deepStrictEqual(
        fake.requests.filter((request) => request.method === "POST"),
        [],
      );

      addWorkstream(21, "Invoices");
      fake.addSubIssue(fake.issue(shop, 12), fake.issue(shop, 21));

      yield* poll;

      assert.isTrue(
        fake.requests.some(
          (request) => request.method === "POST" && request.path === "/repos/acme/shop/issues",
        ),
      );
    }).pipe(Effect.provide(services)),
  );

  it.live("visits an open bucket one time while a new closed bucket refuses its closed issue", () =>
    Effect.gen(function* () {
      yield* reset;
      addWorkstream();
      addBucket(41, "Bucket 1 of #12", false);
      addSubIssues(41, 50, 50, 51);
      fake.refusedAdds.add(fake.key(shop, 51));

      yield* poll;

      assert.isTrue(fake.has(shop, 51));
      const reads = fake.requests.filter(
        (request) => request.method === "GET" && request.path.endsWith("/issues/41/sub_issues"),
      );
      assert.strictEqual(reads.length, 1);
      const refused = fake.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/issues/51/sub_issues"),
      );
      assert.strictEqual(refused.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "marks the issue of another repository and not the issue with the same number in the Workstream repository",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        addWorkstream();
        const foreign = fake.add(garden, 7, "Water the plants");
        fake.addSubIssue(fake.issue(shop, 12), foreign);
        addWorkstream(13, "Billing");
        fake.add(shop, 7, "Add invoices");
        fake.addSubIssue(fake.issue(shop, 13), fake.issue(shop, 7));
        addSubIssues(12, 100, 150, 100);

        yield* pollUntil(thirtyDirect);

        const bucketOf = Effect.fn("bucketOf")(function* (repository: string) {
          const [row] = yield* sql<{ bucket: number }>`
          SELECT coalesce(json_extract(metadata, '$.github.bucket'), 0) AS bucket FROM issues
          WHERE repository = ${repository} AND number = 7`;
          return row?.bucket;
        });
        assert.notStrictEqual(yield* bucketOf(garden), 0);
        assert.strictEqual(yield* bucketOf(shop), 0);
        const own = Effect.fn("own")(function* (repository: string) {
          const [row] = yield* sql<{ count: number }>`
          SELECT count(*) AS count FROM own_writes WHERE field = 'bucket' AND number = 7 AND repository = ${repository}`;
          return row?.count;
        });
        assert.strictEqual(yield* own(garden), 1);
        assert.strictEqual(yield* own(shop), 0);
      }).pipe(Effect.provide(services)),
  );
});
