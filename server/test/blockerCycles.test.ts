import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import {
  BlockerCycles,
  type BlockerEdges,
  type BlockerIssue,
  cycleComponents,
  cyclePath,
} from "../src/BlockerCycles.ts";
import { GoSession } from "../src/GoSession.ts";
import { testDatabase } from "./testDatabase.ts";

interface Event {
  readonly workstreamRepository: string;
  readonly workstream: number;
  readonly kind: string;
  readonly text: string;
}

const events = Ref.makeUnsafe<ReadonlyArray<Event>>([]);

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = BlockerCycles.layer.pipe(
  Layer.provide(
    Layer.mock(GoSession)({
      leadEvent: (event) => Ref.update(events, (all) => [...all, event]),
    }),
  ),
  Layer.provideMerge(database),
);

const issue = (number: number, repository = "owner/shop"): BlockerIssue => ({ repository, number });

const graph = (pairs: ReadonlyArray<readonly [BlockerIssue, BlockerIssue]>): BlockerEdges => {
  const edges = new Map<string, { blocked: BlockerIssue; blockers: Array<BlockerIssue> }>();
  for (const [blocked, blocker] of pairs) {
    const key = `${blocked.repository}#${blocked.number}`;
    const entry = edges.get(key) ?? { blocked, blockers: [] };
    edges.set(key, entry);
    entry.blockers.push(blocker);
  }
  return edges;
};

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM blocker_cycles`;
  yield* sql`DELETE FROM blockers`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* Ref.set(events, []);
});

const addWorkstream = (id: number, number: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
      VALUES (${id}, 'owner/shop', ${number}, 'open', 'W')`;
  });

const addIssue = (id: number, number: number, workstream: number, title: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
      VALUES (${id}, 'owner/shop', ${number}, ${title}, '', 'open', 'owner', ${workstream})`;
  });

const addBlocker = (blocked: number, blocker: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO blockers (issue, blocker) VALUES (${blocked}, ${blocker})`;
  });

const addCycle = Effect.gen(function* () {
  yield* addWorkstream(1, 12);
  yield* addIssue(41, 41, 1, "Add plan model");
  yield* addIssue(42, 42, 1, "Let customers change plans");
  yield* addIssue(43, 43, 1, "Show the plan price");
  yield* addBlocker(41, 42);
  yield* addBlocker(42, 43);
  yield* addBlocker(43, 41);
});

describe("cycleComponents and cyclePath", () => {
  it("finds a cycle and ignores an issue that only waits for it", () => {
    const edges = graph([
      [issue(1), issue(2)],
      [issue(2), issue(1)],
      [issue(3), issue(1)],
    ]);
    const components = cycleComponents(edges);
    assert.deepStrictEqual(components, [[issue(1), issue(2)]]);
    assert.deepStrictEqual(cyclePath(edges, components[0] ?? []), [issue(1), issue(2)]);
  });

  it("gives no component for a graph with no cycle", () => {
    assert.deepStrictEqual(cycleComponents(graph([[issue(1), issue(2)]])), []);
  });
});

describe("BlockerCycles", () => {
  it.effect(
    "gives one event with the path in order to the Workstream of a cycle of three issues",
    () =>
      Effect.gen(function* () {
        yield* reset;
        yield* addCycle;
        const cycles = yield* BlockerCycles;

        yield* cycles.report;
        yield* cycles.report;

        const all = yield* Ref.get(events);
        assert.strictEqual(all.length, 1);
        assert.strictEqual(all[0]?.workstream, 12);
        assert.strictEqual(all[0]?.kind, "blocker_cycle");
        assert.include(
          all[0]?.text ?? "",
          `cycle of blockers: #41 "Add plan model" is blocked by #42 "Let customers change plans", #42 "Let customers change plans" is blocked by #43 "Show the plan price", and #43 "Show the plan price" is blocked by #41 "Add plan model". Thus no issue of the cycle can start.`,
        );
        assert.notInclude(all[0]?.text ?? "", "also holds");
      }).pipe(Effect.provide(services)),
  );

  it.effect("gives one event to each Workstream that has an issue of the cycle", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addWorkstream(1, 12);
      yield* addWorkstream(2, 13);
      yield* addIssue(41, 41, 1, "Add plan model");
      yield* addIssue(60, 60, 2, "Invoice model");
      yield* addBlocker(41, 60);
      yield* addBlocker(60, 41);
      const cycles = yield* BlockerCycles;

      yield* cycles.report;

      const all = yield* Ref.get(events);
      assert.deepStrictEqual(all.map((event) => event.workstream).toSorted(), [12, 13]);
      for (const event of all) {
        assert.include(
          event.text,
          `cycle of blockers: #41 "Add plan model" is blocked by #60 "Invoice model", and #60 "Invoice model" is blocked by #41 "Add plan model".`,
        );
      }
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a new event to a cycle that goes away and comes back", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* addCycle;
      const sql = yield* SqlClient.SqlClient;
      const cycles = yield* BlockerCycles;
      yield* cycles.report;
      assert.strictEqual((yield* sql`SELECT * FROM blocker_cycles`).length, 1);

      yield* sql`DELETE FROM blockers WHERE issue = 43`;
      yield* cycles.report;
      assert.strictEqual((yield* sql`SELECT * FROM blocker_cycles`).length, 0);
      assert.strictEqual((yield* Ref.get(events)).length, 1);

      yield* addBlocker(43, 41);
      yield* cycles.report;
      assert.strictEqual((yield* Ref.get(events)).length, 2);
    }).pipe(Effect.provide(services)),
  );
});
