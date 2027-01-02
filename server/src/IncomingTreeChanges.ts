import { Config, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  BlockersApplied,
  BlockersChange,
  ParentApplied,
  ParentChange,
  TreeIssue,
  TreeIssueApplied,
  TreeIssueChange,
  TreeIssueOf,
} from "./api/IncomingTreeChanges.ts";
import {
  GitHub,
  issue as readIssue,
  issueBlockedBy,
  issueFields,
  subIssues as readSubIssues,
} from "./GitHub.ts";
import type { GitHubError, Repository, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";
import { OutgoingChanges } from "./OutgoingChanges.ts";
import type { GoSocketError } from "./GoSocket.ts";

const removedChange = "removed";
const addedChange = "added";
const blockersField = "blockers";
const parentField = "parent";
const workstreamLabel = "mobius:workstream";
const projectLabel = "mobius:project";
const evergreenLabel = "mobius:evergreen";
const labeledChange = "labeled";
const closedChange = "closed";
const writeMarkerPrefix = "<!-- mobius:write ";

const ParentMetadata = Schema.fromJsonString(
  Schema.Struct({ parent_repository: Schema.String, parent: Schema.Int }),
);

// withoutWriteMarker gives the body of a comment with no hidden marker of an outgoing change.
const withoutWriteMarker = (body: string) => {
  const end = body.indexOf(`\n\n${writeMarkerPrefix}`);
  return end < 0 ? body : body.slice(0, end);
};

// isAppActor tells if actor is the bot of the App of one of the repositories.
const isAppActor = (actor: string, ...repositories: ReadonlyArray<Option.Option<Repository>>) =>
  repositories.some(
    (found) =>
      Option.isSome(found) && actor.toLowerCase() === `${found.value.appSlug}[bot]`.toLowerCase(),
  );

const TitleMetadata = Schema.fromJsonString(Schema.Struct({ title: Schema.String }));
const LabelMetadata = Schema.fromJsonString(Schema.Struct({ label: Schema.String }));

interface ParentTarget {
  readonly workstreamID: number;
  readonly workstreamRepository: string;
  readonly workstreamNumber: number;
  readonly parent: number | null;
}

const BlockerMetadata = Schema.fromJsonString(
  Schema.Struct({ blocker_repository: Schema.String, blocker: Schema.Int }),
);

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
    // repository. trusted tells if the actor is a trusted user. For an actor that is not, it changes nothing, and it
    // adds and sends the outgoing change that writes the blockers of the row back to GitHub.
    readonly applyBlockers: (
      repository: string,
      change: typeof BlockersChange.Type,
      trusted: boolean,
    ) => Effect.Effect<
      typeof BlockersApplied.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // applyParent applies the incoming parent change of an issue, read from the polled repository. trusted tells if the
    // actor is a trusted user. For an actor that is not, it changes nothing and writes the parent back to GitHub
    // with an outgoing change: the parent of the row for an issue in a tree, and the parent of the change for an added
    // parent of an issue in no tree. added is true when the change put an issue that had no row in a tree into it.
    readonly applyParent: (
      repository: string,
      change: typeof ParentChange.Type,
      trusted: boolean,
    ) => Effect.Effect<
      typeof ParentApplied.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // applyTreeIssue applies the incoming change of the title, body, state, kind or evergreen label of an issue in a
    // Workstream tree, and gives inTree false when the issue is in no tree. An actor that may change the row is a
    // trusted user, or the App for the state. For another actor, it adds an outgoing change that writes the field of
    // the row back, and it sends that change through Go.
    readonly applyTreeIssue: (
      repository: string,
      change: typeof TreeIssueChange.Type,
      trusted: boolean,
    ) => Effect.Effect<
      typeof TreeIssueApplied.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
  }
>()("mobius/server/IncomingTreeChanges") {
  static readonly layer = Layer.effect(
    IncomingTreeChanges,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const outgoing = yield* OutgoingChanges;
      const uiURL = yield* Config.String("MOBIUS_UI_URL").pipe(Config.withDefault(""));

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

      const walk = Effect.fnUntraced(function* (rootID: number) {
        const order = [rootID];
        const seen = new Set(order);
        for (let i = 0; i < order.length; i++) {
          const children = yield* childIDs(order[i]);
          for (const child of children) {
            if (!seen.has(child.id)) {
              seen.add(child.id);
              order.push(child.id);
            }
          }
        }
        return order;
      });

      const subtreeIDs = Effect.fn("IncomingTreeChanges.subtreeIDs")(function* (rootID: number) {
        return yield* database(walk(rootID));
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
          return {};
        }
        const issueID = node.value.id;
        const from = yield* github.repository(repository);
        if (!trusted) {
          yield* writeBackTreeIssue(from, issueID, {
            repository: change.repository,
            number: change.number,
            field: blockersField,
            text: null,
          });
          return {};
        }
        const meta = yield* database(Schema.decodeEffect(BlockerMetadata)(change.metadata));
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
          return {};
        }
        const stored = yield* database(
          findIssueID({ repository: blockerRepoName, number: meta.blocker }),
        );
        const read = Option.isSome(stored)
          ? Option.none()
          : yield* readBlockerIssue(from, blockerRepoName, meta.blocker, change);
        if (Option.isNone(stored) && Option.isNone(read)) {
          return {};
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
        return {};
      });

      const ParentNode = Schema.Struct({
        id: Schema.Int,
        workstream: Schema.NullOr(Schema.Int),
        workstreamRepository: Schema.NullOr(Schema.String),
        workstreamNumber: Schema.NullOr(Schema.Int),
        workstreamState: Schema.NullOr(Schema.String),
      });

      const findParentNode = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: ParentNode,
        execute: (row) => sql`
          SELECT i.id, i.workstream, w.repository AS workstreamRepository, w.number AS workstreamNumber,
                 w.state AS workstreamState
          FROM issues i
          LEFT JOIN workstreams w ON w.id = i.workstream
          WHERE i.repository = ${row.repository} AND i.number = ${row.number}`,
      });

      const WorkstreamRow = Schema.Struct({
        id: Schema.Int,
        repository: Schema.String,
        number: Schema.Int,
      });

      const findOpenWorkstream = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: WorkstreamRow,
        execute: (row) => sql`
          SELECT id, repository, CAST(number AS INTEGER) AS number FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const findBucketWorkstream = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: WorkstreamRow,
        execute: (row) => sql`
          SELECT w.id, w.repository, CAST(w.number AS INTEGER) AS number
          FROM workstreams w
          WHERE w.repository = ${row.repository} AND w.state = 'open' AND w.number IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM json_each(coalesce(json_extract(w.metadata, '$.github.buckets'), '[]')) b
              WHERE json_extract(b.value, '$.number') = ${row.number})`,
      });

      // resolveParentTarget gives the open Workstream that the parent issue belongs to, and the parent row in its tree.
      // The parent is a Workstream issue, a bucket of a Workstream, or an issue in the tree of an open Workstream.
      const resolveParentTarget = Effect.fnUntraced(function* (repository: string, number: number) {
        const workstream = yield* findOpenWorkstream({ repository, number });
        if (Option.isSome(workstream)) {
          return Option.some<ParentTarget>({
            workstreamID: workstream.value.id,
            workstreamRepository: workstream.value.repository,
            workstreamNumber: workstream.value.number,
            parent: null,
          });
        }
        const bucket = yield* findBucketWorkstream({ repository, number });
        if (Option.isSome(bucket)) {
          return Option.some<ParentTarget>({
            workstreamID: bucket.value.id,
            workstreamRepository: bucket.value.repository,
            workstreamNumber: bucket.value.number,
            parent: null,
          });
        }
        const node = yield* findParentNode({ repository, number });
        if (Option.isNone(node)) {
          return Option.none<ParentTarget>();
        }
        const found = node.value;
        if (
          found.workstream === null ||
          found.workstreamState !== "open" ||
          found.workstreamRepository === null ||
          found.workstreamNumber === null
        ) {
          return Option.none<ParentTarget>();
        }
        return Option.some<ParentTarget>({
          workstreamID: found.workstream,
          workstreamRepository: found.workstreamRepository,
          workstreamNumber: found.workstreamNumber,
          parent: found.id,
        });
      });

      const addCopiedIssue = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          title: Schema.String,
          body: Schema.String,
          state: Schema.String,
          author: Schema.String,
          workstream: Schema.Int,
          parent: Schema.NullOr(Schema.Int),
          kind: Schema.String,
          github: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, workstream, parent, kind, evergreen, triage, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author},
                  ${row.workstream}, ${row.parent}, ${row.kind},
                  ${row.kind} = 'project' AND EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:evergreen'),
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:triage'),
                  json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            title = CASE WHEN issues.workstream IS NULL THEN excluded.title ELSE issues.title END,
            body = CASE WHEN issues.workstream IS NULL THEN excluded.body ELSE issues.body END,
            state = CASE WHEN issues.workstream IS NULL THEN excluded.state ELSE issues.state END,
            kind = CASE WHEN issues.workstream IS NULL THEN excluded.kind ELSE issues.kind END,
            evergreen = CASE WHEN issues.workstream IS NULL THEN excluded.evergreen ELSE issues.evergreen END,
            author = excluded.author,
            workstream = excluded.workstream,
            parent = CASE
              WHEN EXISTS (SELECT 1 FROM outgoing_changes c WHERE c.issue = issues.id AND c.field = 'parent' AND c.status = 'pending')
              THEN issues.parent
              ELSE excluded.parent
            END,
            metadata = json_set(issues.metadata, '$.github', json(json_extract(excluded.metadata, '$.github')))`,
      });

      const setParentAndWorkstream = SqlSchema.void({
        Request: Schema.Struct({
          id: Schema.Int,
          workstream: Schema.Int,
          parent: Schema.NullOr(Schema.Int),
        }),
        execute: (row) =>
          sql`UPDATE issues SET workstream = ${row.workstream}, parent = ${row.parent} WHERE id = ${row.id}`,
      });

      const clearBucket = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) =>
          sql`UPDATE issues SET metadata = json_remove(metadata, '$.github.bucket') WHERE id = ${id}`,
      });

      const setWorkstream = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, workstream: Schema.Int }),
        execute: (row) =>
          sql`UPDATE issues SET workstream = ${row.workstream} WHERE id = ${row.id}`,
      });

      const detachIssue = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`UPDATE issues
          SET workstream = NULL, parent = NULL, metadata = json_remove(metadata, '$.github.bucket')
          WHERE id = ${id}`,
      });

      // detachIssueSubtree removes the root and its descendants from their Workstream, and deletes the issue rows that
      // nothing uses.
      const detachIssueSubtree = Effect.fnUntraced(function* (rootID: number) {
        const ids = yield* walk(rootID);
        for (const id of ids) {
          yield* detachIssue(id);
        }
        yield* deleteUnusedIssues;
      });

      const withoutChatLink = (repository: string, workstream: number, body: string) => {
        const link = `[Open the Lead chat in Mobius](${uiURL}/workstreams/${repository}/${workstream})`;
        const kept =
          uiURL === ""
            ? body
            : body
                .split("\n")
                .filter((line) => line.trim() !== link)
                .join("\n");
        return kept.replace(/[ \t\r\n]+$/, "");
      };

      // readChildIssue reads the child from its own repository, or else from the sub-issues of its parent.
      const readChildIssue = Effect.fn("IncomingTreeChanges.readChildIssue")(function* (
        from: Repository,
        childRepoName: string,
        childNumber: number,
        parentRepoName: string,
        parentNumber: number,
      ) {
        const childRepo = yield* namedRepository(childRepoName, from);
        if (Option.isSome(childRepo)) {
          return yield* readIssue(childRepo.value, childNumber);
        }
        const parentRepo = yield* namedRepository(parentRepoName, from);
        if (Option.isNone(parentRepo)) {
          return Option.none();
        }
        const children = yield* readSubIssues(parentRepo.value, parentNumber);
        return Option.fromNullishOr(
          children.find(
            (child) =>
              blockerRepository(child, parentRepo.value.fullName).toLowerCase() ===
                childRepoName.toLowerCase() && child.number === childNumber,
          ),
        );
      });

      const applyParent = Effect.fn("IncomingTreeChanges.applyParent")(function* (
        repository: string,
        change: typeof ParentChange.Type,
        trusted: boolean,
      ) {
        const unchanged = { added: false };
        const node = yield* database(findNode(change));
        const inTree = Option.isSome(node) && node.value.workstream !== null;
        const meta = yield* database(Schema.decodeEffect(ParentMetadata)(change.metadata));
        const from = yield* github.repository(repository);
        const parentRepo = yield* namedRepository(meta.parent_repository, from);
        const targetRepo = yield* namedRepository(change.repository, from);
        const fromApp = isAppActor(change.actor, Option.some(from), targetRepo, parentRepo);
        if (fromApp) {
          if (inTree || change.change !== addedChange) {
            return unchanged;
          }
        } else if (!trusted) {
          if (inTree) {
            yield* writeBackTreeIssue(from, node.value.id, {
              repository: change.repository,
              number: change.number,
              field: parentField,
              text: null,
            });
          } else if (change.change === addedChange) {
            yield* writeBackTreeIssue(from, null, {
              repository: change.repository,
              number: change.number,
              field: parentField,
              text: change.metadata,
            });
          }
          return unchanged;
        }
        if (change.change === removedChange) {
          if (!inTree) {
            return unchanged;
          }
          yield* database(sql.withTransaction(detachIssueSubtree(node.value.id)));
          yield* goSocket.publishWorkstreams;
          return unchanged;
        }
        const parentRepoName = Option.match(parentRepo, {
          onNone: () => meta.parent_repository,
          onSome: (value) => value.fullName,
        });
        const target = yield* database(resolveParentTarget(parentRepoName, meta.parent));
        if (Option.isNone(target)) {
          if (inTree) {
            yield* database(sql.withTransaction(detachIssueSubtree(node.value.id)));
            yield* goSocket.publishWorkstreams;
          }
          return unchanged;
        }
        if (!inTree) {
          const read = yield* readChildIssue(
            from,
            change.repository,
            change.number,
            parentRepoName,
            meta.parent,
          );
          if (Option.isNone(read)) {
            return unchanged;
          }
          const fields = issueFields(read.value);
          if (fields.labels.includes(workstreamLabel)) {
            return unchanged;
          }
          const body = withoutChatLink(
            target.value.workstreamRepository,
            target.value.workstreamNumber,
            withoutWriteMarker(fields.body),
          );
          const added = yield* database(
            sql.withTransaction(
              Effect.gen(function* () {
                const again = yield* resolveParentTarget(parentRepoName, meta.parent);
                if (Option.isNone(again)) {
                  return false;
                }
                yield* addCopiedIssue({
                  repository: change.repository,
                  number: change.number,
                  title: fields.title,
                  body,
                  state: fields.state,
                  author: fields.author,
                  workstream: again.value.workstreamID,
                  parent: again.value.parent,
                  kind: fields.kind,
                  github: fields.github,
                });
                return true;
              }),
            ),
          );
          if (added) {
            yield* goSocket.publishWorkstreams;
          }
          return { ...unchanged, added };
        }
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const current = yield* findNode(change);
              if (Option.isNone(current)) {
                return;
              }
              const moved = current.value;
              const again = yield* resolveParentTarget(parentRepoName, meta.parent);
              if (Option.isNone(again)) {
                return;
              }
              const subtree = yield* walk(moved.id);
              if (again.value.parent !== null && subtree.includes(again.value.parent)) {
                return;
              }
              const workstream = again.value.workstreamID;
              yield* setParentAndWorkstream({
                id: moved.id,
                workstream,
                parent: again.value.parent,
              });
              const sameWorkstream = moved.workstream === workstream;
              if (again.value.parent !== null || !sameWorkstream) {
                yield* clearBucket(moved.id);
              }
              if (!sameWorkstream) {
                for (const id of subtree) {
                  if (id !== moved.id) {
                    yield* setWorkstream({ id, workstream });
                  }
                }
              }
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
        return unchanged;
      });

      const setTitle = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int, title: Schema.String }),
        Result: Id,
        execute: (row) =>
          sql`UPDATE issues SET title = ${row.title} WHERE id = ${row.id} AND title != ${row.title} RETURNING id`,
      });

      const setBody = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int, body: Schema.String }),
        Result: Id,
        execute: (row) =>
          sql`UPDATE issues SET body = ${row.body} WHERE id = ${row.id} AND body != ${row.body} RETURNING id`,
      });

      const setKind = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int, kind: Schema.String }),
        Result: Id,
        execute: (row) => sql`
          UPDATE issues SET kind = ${row.kind}, evergreen = evergreen AND ${row.kind} = 'project'
          WHERE id = ${row.id} AND kind != ${row.kind} RETURNING id`,
      });

      const setEvergreen = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int, evergreen: Schema.Boolean }),
        Result: Id,
        execute: (row) => sql`
          UPDATE issues SET evergreen = ${row.evergreen ? 1 : 0}
          WHERE id = ${row.id} AND evergreen != ${row.evergreen ? 1 : 0} RETURNING id`,
      });

      const addIssueChange = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          issue: Schema.NullOr(Schema.Int),
          field: Schema.String,
          text: Schema.NullOr(Schema.String),
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, issue, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.issue}, ${row.field}, ${row.text}, 'pending', ${row.at})
          RETURNING id`,
      });

      const writeBackTreeIssue = Effect.fn("IncomingTreeChanges.writeBackTreeIssue")(function* (
        from: Repository,
        issueID: number | null,
        write: {
          readonly repository: string;
          readonly number: number;
          readonly field: string;
          readonly text: string | null;
        },
      ) {
        const id = yield* database(
          addIssueChange({
            repository: write.repository,
            number: write.number,
            issue: issueID,
            field: write.field,
            text: write.text,
            at: DateTime.formatIso(yield* DateTime.now),
          }),
        );
        const target = yield* namedRepository(write.repository, from);
        yield* outgoing.sendNow(
          Option.match(target, { onNone: () => from.fullName, onSome: (value) => value.fullName }),
          id.id,
        );
      });

      const applyTreeIssue = Effect.fn("IncomingTreeChanges.applyTreeIssue")(function* (
        repository: string,
        change: typeof TreeIssueChange.Type,
        trusted: boolean,
      ) {
        const found = yield* treeIssueOf(change.repository, change.number);
        const row = found.issue;
        if (row === null || row.workstreamRepository === null || row.workstreamNumber === null) {
          return { inTree: false };
        }
        const from = yield* github.repository(repository);
        const target = yield* namedRepository(change.repository, from);
        const changeRepo = Option.getOrElse(target, () => from);
        const mayChange =
          trusted ||
          (change.field === "state" && isAppActor(change.actor, Option.some(from), target));
        if (!mayChange) {
          yield* writeBackTreeIssue(from, row.id, { ...change, text: null });
          return { inTree: true };
        }
        let changed = 0;
        if (change.field === "title") {
          const meta = yield* database(Schema.decodeEffect(TitleMetadata)(change.metadata));
          changed = (yield* database(setTitle({ id: row.id, title: meta.title }))).length;
        } else if (change.field === "body") {
          const read = yield* readIssue(changeRepo, change.number);
          if (Option.isNone(read)) {
            return { inTree: true };
          }
          const body = withoutChatLink(
            row.workstreamRepository,
            row.workstreamNumber,
            withoutWriteMarker(issueFields(read.value).body),
          );
          changed = (yield* database(setBody({ id: row.id, body }))).length;
        } else if (change.field === "state") {
          changed = yield* goSocket.setCopiedIssueState(
            change.repository,
            change.number,
            change.change === closedChange ? "closed" : "open",
          );
        } else if (change.field === "kind") {
          const meta = yield* database(Schema.decodeEffect(LabelMetadata)(change.metadata));
          if (meta.label !== projectLabel) {
            return { inTree: true };
          }
          const project = change.change === labeledChange;
          const evergreen = project
            ? yield* readIssue(changeRepo, change.number).pipe(
                Effect.map((read) =>
                  Option.map(read, (value) => issueFields(value).labels.includes(evergreenLabel)),
                ),
              )
            : Option.some(false);
          if (Option.isNone(evergreen)) {
            return { inTree: true };
          }
          changed = yield* database(
            sql.withTransaction(
              Effect.gen(function* () {
                const kind = (yield* setKind({ id: row.id, kind: project ? "project" : "task" }))
                  .length;
                const marked = evergreen.value
                  ? (yield* setEvergreen({ id: row.id, evergreen: true })).length
                  : 0;
                return kind + marked;
              }),
            ),
          );
        } else if (change.field === "evergreen" && row.kind === "project") {
          changed = (yield* database(
            setEvergreen({ id: row.id, evergreen: change.change === labeledChange }),
          )).length;
        }
        if (changed > 0) {
          yield* goSocket.publishWorkstreams;
        }
        return { inTree: true };
      });

      return IncomingTreeChanges.of({
        treeIssueOf,
        subtreeIDs,
        applyBlockers,
        applyParent,
        applyTreeIssue,
      });
    }),
  );
}
