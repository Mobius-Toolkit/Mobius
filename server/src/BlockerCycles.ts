import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { eventRef } from "./DeploymentTodos.ts";
import { GoSession } from "./GoSession.ts";
import type { ChatLink, GoSocketError } from "./GoSocket.ts";

export interface BlockerIssue {
  readonly repository: string;
  readonly number: number;
}

interface Node {
  readonly repository: string;
  readonly workstream: number;
}

const reference = (issue: BlockerIssue) => `${issue.repository}#${issue.number}`;

const compareIssues = (a: BlockerIssue, b: BlockerIssue) => {
  const [left, right] = [reference(a), reference(b)];
  return left < right ? -1 : left > right ? 1 : 0;
};

const sameIssue = (a: BlockerIssue, b: BlockerIssue) =>
  a.repository === b.repository && a.number === b.number;

const node0: BlockerIssue = { repository: "", number: 0 };

export type BlockerEdges = ReadonlyMap<
  string,
  { readonly blocked: BlockerIssue; readonly blockers: ReadonlyArray<BlockerIssue> }
>;

const Edge = Schema.Struct({
  repository: Schema.String,
  workstream: Schema.Int,
  issueRepository: Schema.String,
  number: Schema.Int,
  blockerRepository: Schema.String,
  blockerNumber: Schema.Int,
});

const StoredCycle = Schema.Struct({
  cycle: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

// cycleComponents gives the strongly connected components of the graph with two or more issues, each sorted, in sorted
// order. An edge goes from a blocked issue to its blocker.
export const cycleComponents = (
  edges: BlockerEdges,
): ReadonlyArray<ReadonlyArray<BlockerIssue>> => {
  const nodes = [...edges.values()].map((entry) => entry.blocked).toSorted(compareIssues);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: Array<BlockerIssue> = [];
  const components: Array<Array<BlockerIssue>> = [];

  const visit = (node: BlockerIssue): void => {
    const key = reference(node);
    const own = index.size + 1;
    index.set(key, own);
    low.set(key, own);
    stack.push(node);
    onStack.add(key);
    for (const next of edges.get(key)?.blockers ?? []) {
      const nextKey = reference(next);
      const nextIndex = index.get(nextKey);
      if (nextIndex === undefined) {
        visit(next);
        low.set(key, Math.min(low.get(key) ?? own, low.get(nextKey) ?? own));
      } else if (onStack.has(nextKey)) {
        low.set(key, Math.min(low.get(key) ?? own, nextIndex));
      }
    }
    if (low.get(key) !== own) {
      return;
    }
    const component: Array<BlockerIssue> = [];
    for (;;) {
      const last = stack.pop();
      if (last === undefined) {
        break;
      }
      onStack.delete(reference(last));
      component.push(last);
      if (sameIssue(last, node)) {
        break;
      }
    }
    if (component.length > 1) {
      components.push(component.toSorted(compareIssues));
    }
  };

  for (const node of nodes) {
    if (!index.has(reference(node))) {
      visit(node);
    }
  }
  return components.toSorted((a, b) => compareIssues(a[0] ?? node0, b[0] ?? node0));
};

// cyclePath gives the issues of one cycle through the component, from its smallest issue, so that each issue is blocked
// by the next one and the last by the first.
export const cyclePath = (
  edges: BlockerEdges,
  component: ReadonlyArray<BlockerIssue>,
): ReadonlyArray<BlockerIssue> => {
  const start = component[0];
  if (start === undefined) {
    return [];
  }
  const visited = new Set<string>([reference(start)]);
  const walk = (path: ReadonlyArray<BlockerIssue>): ReadonlyArray<BlockerIssue> | undefined => {
    const node = path[path.length - 1];
    for (const next of node === undefined ? [] : (edges.get(reference(node))?.blockers ?? [])) {
      if (sameIssue(next, start) && path.length > 1) {
        return path;
      }
      if (visited.has(reference(next)) || !component.some((issue) => sameIssue(issue, next))) {
        continue;
      }
      visited.add(reference(next));
      const found = walk([...path, next]);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return walk([start]) ?? [];
};

const pad = (value: number) => String(value).padStart(2, "0");

const formatTime = (time: DateTime.Utc) => {
  const parts = DateTime.toPartsUtc(time);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)} UTC`;
};

// blockerCycleText gives the text of the event for the Workstream in repository. The path is the issues of one cycle in
// blocker order, and component holds all issues of the cycle.
export const blockerCycleText = (
  time: DateTime.Utc,
  repository: string,
  component: ReadonlyArray<BlockerIssue>,
  path: ReadonlyArray<BlockerIssue>,
  titles: ReadonlyMap<string, string>,
) => {
  const links: Array<typeof ChatLink.Type> = [];
  const ref = (issue: BlockerIssue) => {
    const name = `${eventRef(repository, issue.repository, issue.number)} "${titles.get(reference(issue)) ?? ""}"`;
    const link = {
      text: name,
      kind: "task",
      repository: issue.repository,
      number: issue.number,
      name: "",
    };
    if (
      !links.some(
        (other) =>
          other.text === link.text &&
          other.repository === link.repository &&
          other.number === link.number,
      )
    ) {
      links.push(link);
    }
    return name;
  };
  const steps = path.map((issue, position) => {
    const step = `${ref(issue)} is blocked by ${ref(path[(position + 1) % path.length] ?? issue)}`;
    return position === path.length - 1 ? `and ${step}` : step;
  });
  let text = `${formatTime(time)} cycle of blockers: ${steps.join(", ")}. Thus no issue of the cycle can start. Remove one blocker of the cycle with \`update_blockers\`.`;
  const others = component
    .filter((issue) => !path.some((member) => sameIssue(member, issue)))
    .map(ref);
  if (others.length === 1) {
    text += ` The cycle also holds ${others[0]}.`;
  } else if (others.length > 1) {
    text += ` The cycle also holds ${others.slice(0, -1).join(", ")} and ${others[others.length - 1]}.`;
  }
  return { text, links };
};

export class BlockerCycles extends Context.Service<
  BlockerCycles,
  {
    // report tells the Lead of each Workstream that has an issue in a cycle of blockers, one time for each cycle. The
    // edges of one cycle can be in the copies of many repositories, so it reads them all. A failure ends the step, and
    // the next poll runs it again.
    readonly report: Effect.Effect<void, DatabaseError | GoSocketError>;
  }
>()("mobius/server/BlockerCycles") {
  static readonly layer = Layer.effect(
    BlockerCycles,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const go = yield* GoSession;

      const readEdges = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Edge,
        execute: () => sql`
          SELECT w.repository, CAST(w.number AS INTEGER) AS workstream, i.repository AS issueRepository,
                 CAST(i.number AS INTEGER) AS number, bi.repository AS blockerRepository,
                 CAST(bi.number AS INTEGER) AS blockerNumber
          FROM blockers b
          JOIN issues i ON i.id = b.issue
          JOIN workstreams w ON w.id = i.workstream
          JOIN issues bi ON bi.id = b.blocker AND bi.state = 'open'`,
      });

      const readStored = SqlSchema.findAll({
        Request: Schema.Void,
        Result: StoredCycle,
        execute: () => sql`SELECT cycle, repository, workstream FROM blocker_cycles`,
      });

      const readTitle = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ title: Schema.String }),
        execute: (row) => sql`
          SELECT title FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const report = Effect.gen(function* () {
        const rows = yield* database(readEdges(undefined));
        const edges = new Map<string, { blocked: BlockerIssue; blockers: Array<BlockerIssue> }>();
        const workstreams = new Map<string, Array<Node>>();
        for (const row of rows) {
          const blocked = { repository: row.issueRepository, number: row.number };
          const blocker = { repository: row.blockerRepository, number: row.blockerNumber };
          const key = reference(blocked);
          const entry = edges.get(key) ?? { blocked, blockers: [] };
          edges.set(key, entry);
          if (!entry.blockers.some((other) => sameIssue(other, blocker))) {
            entry.blockers.push(blocker);
          }
          const nodes = workstreams.get(key) ?? [];
          workstreams.set(key, nodes);
          if (
            !nodes.some(
              (node) => node.repository === row.repository && node.workstream === row.workstream,
            )
          ) {
            nodes.push({ repository: row.repository, workstream: row.workstream });
          }
        }
        for (const entry of edges.values()) {
          entry.blockers.sort(compareIssues);
        }
        const stored = yield* database(readStored(undefined));
        const reported = new Set(
          stored.map((row) => `${row.cycle}\0${row.repository}\0${row.workstream}`),
        );
        const found = new Set<string>();
        for (const component of cycleComponents(edges)) {
          const key = component.map(reference).join(" ");
          found.add(key);
          const targets: Array<Node> = [];
          for (const issue of component) {
            for (const node of workstreams.get(reference(issue)) ?? []) {
              if (
                !targets.some(
                  (other) =>
                    other.repository === node.repository && other.workstream === node.workstream,
                )
              ) {
                targets.push(node);
              }
            }
          }
          const path = cyclePath(edges, component);
          const titles = new Map<string, string>();
          for (const issue of component) {
            const title = yield* database(readTitle(issue)).pipe(
              Effect.map((row) => (row._tag === "Some" ? row.value.title : "")),
              Effect.catchTag("DatabaseError", (error) =>
                Effect.logWarning("read the title of an issue for a cycle of blockers").pipe(
                  Effect.annotateLogs({ issue: reference(issue), error: String(error.cause) }),
                  Effect.as(""),
                ),
              ),
            );
            titles.set(reference(issue), title);
          }
          for (const target of targets) {
            if (reported.has(`${key}\0${target.repository}\0${target.workstream}`)) {
              continue;
            }
            const now = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
            const { text, links } = blockerCycleText(
              now,
              target.repository,
              component,
              path,
              titles,
            );
            yield* go.leadEvent({
              workstreamRepository: target.repository,
              workstream: target.workstream,
              repository: "",
              issue: 0,
              kind: "blocker_cycle",
              text,
              links,
            });
            yield* database(
              sql`INSERT INTO blocker_cycles (cycle, repository, workstream)
                  VALUES (${key}, ${target.repository}, ${target.workstream})`,
            );
          }
        }
        for (const row of stored) {
          if (!found.has(row.cycle)) {
            yield* database(sql`DELETE FROM blocker_cycles WHERE cycle = ${row.cycle}`);
          }
        }
      });

      return BlockerCycles.of({ report: report });
    }),
  );
}
