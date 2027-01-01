import { Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHub, issue as readIssue, issueBlockedBy, issueFields } from "./GitHub.ts";
import type { GitHubError, Repository, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";

const removedChange = "removed";

export const BlockersChange = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  change: Schema.String,
  metadata: Schema.String,
});

const BlockerMetadata = Schema.fromJsonString(
  Schema.Struct({ blocker_repository: Schema.String, blocker: Schema.Int }),
);

export const BlockersApplied = Schema.Struct({ writeBack: Schema.NullOr(Schema.Int) });

type ReadBlocker = Parameters<typeof issueFields>[0] & {
  readonly number: number;
  readonly repository_url: string;
};

// blockerRepository gives the full name of the repository of the issue. It gives repository for an issue of repository.
const blockerRepository = (found: ReadBlocker, repository: string) =>
  found.repository_url.toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`)
    ? repository
    : found.repository_url.slice(found.repository_url.indexOf("/repos/") + "/repos/".length);

const Id = Schema.Struct({ id: Schema.Int });
const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });

export const TreeIssue = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  number: Schema.NullOr(Schema.Int),
  body: Schema.String,
  state: Schema.String,
  workstream: Schema.NullOr(Schema.Int),
  kind: Schema.String,
  metadata: Schema.String,
  workstreamRepository: Schema.NullOr(Schema.String),
  workstreamNumber: Schema.NullOr(Schema.Int),
});

export const TreeIssueOf = Schema.Struct({
  issue: Schema.NullOr(TreeIssue),
  inTree: Schema.Boolean,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class IncomingTreeChanges extends Context.Service<
  IncomingTreeChanges,
  {
    // treeIssueOf gives the row of the issue, and tells if the issue is in a Workstream tree.
    readonly treeIssueOf: (
      repository: string,
      number: number,
    ) => Effect.Effect<typeof TreeIssueOf.Type, DatabaseError>;
    // subtreeIDs gives the id of the issue root and the ids of all its descendants in the order of a breadth-first
    // walk over `parent`.
    readonly subtreeIDs: (rootID: number) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
    // applyBlockers applies the incoming blocker change of an issue in a Workstream tree, read from the polled
    // repository. trusted tells if the actor is a trusted user. For an actor that is not, it changes nothing and gives
    // the id of the issue row, so Go writes its blockers back to GitHub.
    readonly applyBlockers: (
      repository: string,
      change: typeof BlockersChange.Type,
      trusted: boolean,
    ) => Effect.Effect<
      typeof BlockersApplied.Type,
      DatabaseError | GitHubError | UnknownRepository
    >;
  }
>()("mobius/server/IncomingTreeChanges") {
  static readonly layer = Layer.effect(
    IncomingTreeChanges,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;

      const findTreeIssue = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: TreeIssue,
        execute: (row) => sql`
          SELECT i.id, i.repository, i.number, i.body, i.state, i.workstream, i.kind, i.metadata,
                 w.repository AS workstreamRepository, w.number AS workstreamNumber
          FROM issues i
          LEFT JOIN workstreams w ON w.id = i.workstream
          WHERE i.repository = ${row.repository} AND i.number = ${row.number}`,
      });

      const childIDs = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (parent) => sql`SELECT id FROM issues WHERE parent = ${parent}`,
      });

      const treeIssueOf = Effect.fn("IncomingTreeChanges.treeIssueOf")(function* (
        repository: string,
        number: number,
      ) {
        const found = yield* database(findTreeIssue({ repository, number }));
        if (Option.isNone(found)) {
          return { issue: null, inTree: false };
        }
        const issue = found.value;
        return {
          issue,
          inTree:
            issue.workstream !== null &&
            issue.workstreamRepository !== null &&
            issue.workstreamNumber !== null,
        };
      });

      const subtreeIDs = Effect.fn("IncomingTreeChanges.subtreeIDs")(function* (rootID: number) {
        const order = [rootID];
        const seen = new Set(order);
        for (let i = 0; i < order.length; i++) {
          const children = yield* database(childIDs(order[i]));
          for (const child of children) {
            if (!seen.has(child.id)) {
              seen.add(child.id);
              order.push(child.id);
            }
          }
        }
        return order;
      });

      const findNode = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Schema.Struct({ id: Schema.Int, workstream: Schema.NullOr(Schema.Int) }),
        execute: (row) =>
          sql`SELECT id, workstream FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const findIssueID = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const deleteBlocker = SqlSchema.void({
        Request: Schema.Struct({ issue: Schema.Int, blocker: Schema.Int }),
        execute: (row) =>
          sql`DELETE FROM blockers WHERE issue = ${row.issue} AND blocker = ${row.blocker}`,
      });

      const addBlockerIssue = SqlSchema.findOne({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          title: Schema.String,
          body: Schema.String,
          state: Schema.String,
          author: Schema.String,
          kind: Schema.String,
          github: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, kind, triage, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author}, ${row.kind},
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:triage'),
                  json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            title = CASE WHEN issues.triage THEN issues.title ELSE excluded.title END,
            state = excluded.state,
            author = excluded.author
          RETURNING id`,
      });

      const addBlocker = SqlSchema.void({
        Request: Schema.Struct({ issue: Schema.Int, blocker: Schema.Int }),
        execute: (row) =>
          sql`INSERT INTO blockers (issue, blocker) VALUES (${row.issue}, ${row.blocker}) ON CONFLICT DO NOTHING`,
      });

      // deleteUnusedIssues refuses the pending changes and removes the blockers of the detached issues before it
      // deletes the unused issue rows, so SQLite id reuse cannot give an orphan blocker or a pending outgoing change to
      // a new row.
      const deleteUnusedIssues = Effect.gen(function* () {
        yield* sql`UPDATE outgoing_changes SET status = 'refused'
          WHERE status = 'pending' AND issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
        yield* sql`DELETE FROM blockers WHERE issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
        yield* sql`DELETE FROM issues WHERE workstream IS NULL AND triage = 0 AND start_requested_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM blockers WHERE blockers.blocker = issues.id)`;
      });

      // namedRepository gives the repository with the name, when the App can read it. It gives from for the name of from.
      const namedRepository = Effect.fn("IncomingTreeChanges.namedRepository")(function* (
        name: string,
        from: Repository,
      ) {
        if (name.toLowerCase() === from.fullName.toLowerCase()) {
          return Option.some(from);
        }
        return yield* github.repository(name).pipe(
          Effect.map(Option.some),
          Effect.catchTag("UnknownRepository", () => Effect.succeed(Option.none<Repository>())),
        );
      });

      // readBlockerIssue reads the blocker from its own repository, or else from the blockers of the issue.
      const readBlockerIssue = Effect.fn("IncomingTreeChanges.readBlockerIssue")(function* (
        from: Repository,
        blockerRepoName: string,
        blockerNumber: number,
        change: typeof BlockersChange.Type,
      ) {
        const blockerRepo = yield* namedRepository(blockerRepoName, from);
        if (Option.isSome(blockerRepo)) {
          const found = yield* readIssue(blockerRepo.value, blockerNumber);
          return Option.map(found, (value) => ({ found: value, name: blockerRepo.value.fullName }));
        }
        const issueRepo = yield* namedRepository(change.repository, from);
        if (Option.isNone(issueRepo)) {
          return Option.none();
        }
        const blockers = yield* issueBlockedBy(issueRepo.value, change.number);
        for (const blocker of blockers) {
          const name = blockerRepository(blocker, issueRepo.value.fullName);
          if (
            name.toLowerCase() === blockerRepoName.toLowerCase() &&
            blocker.number === blockerNumber
          ) {
            return Option.some({ found: blocker, name });
          }
        }
        return Option.none();
      });

      const applyBlockers = Effect.fn("IncomingTreeChanges.applyBlockers")(function* (
        repository: string,
        change: typeof BlockersChange.Type,
        trusted: boolean,
      ) {
        const node = yield* database(findNode(change));
        if (Option.isNone(node) || node.value.workstream === null) {
          return { writeBack: null };
        }
        const issueID = node.value.id;
        if (!trusted) {
          return { writeBack: issueID };
        }
        const meta = yield* database(Schema.decodeEffect(BlockerMetadata)(change.metadata));
        const from = yield* github.repository(repository);
        const named = yield* namedRepository(meta.blocker_repository, from);
        const blockerRepoName = Option.match(named, {
          onNone: () => meta.blocker_repository,
          onSome: (value) => value.fullName,
        });
        if (change.change === removedChange) {
          yield* database(
            sql.withTransaction(
              Effect.gen(function* () {
                const blockerRow = yield* findIssueID({
                  repository: blockerRepoName,
                  number: meta.blocker,
                });
                if (Option.isNone(blockerRow)) {
                  return;
                }
                yield* deleteBlocker({ issue: issueID, blocker: blockerRow.value.id });
                yield* deleteUnusedIssues;
              }),
            ),
          );
          yield* goSocket.publishWorkstreams;
          return { writeBack: null };
        }
        const stored = yield* database(
          findIssueID({ repository: blockerRepoName, number: meta.blocker }),
        );
        const read = Option.isSome(stored)
          ? Option.none()
          : yield* readBlockerIssue(from, blockerRepoName, meta.blocker, change);
        if (Option.isNone(stored) && Option.isNone(read)) {
          return { writeBack: null };
        }
        const name = Option.match(read, {
          onNone: () => blockerRepoName,
          onSome: (value) => value.name,
        });
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const blockerRow = yield* findIssueID({ repository: name, number: meta.blocker });
              if (Option.isSome(blockerRow)) {
                yield* addBlocker({ issue: issueID, blocker: blockerRow.value.id });
                return;
              }
              if (Option.isNone(read)) {
                return;
              }
              const added = yield* addBlockerIssue({
                repository: name,
                number: meta.blocker,
                ...issueFields(read.value.found),
              });
              yield* addBlocker({ issue: issueID, blocker: added.id });
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
        return { writeBack: null };
      });

      return IncomingTreeChanges.of({ treeIssueOf, subtreeIDs, applyBlockers });
    }),
  );
}
