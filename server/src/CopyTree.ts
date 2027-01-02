import { Config, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  GitHub,
  GitHubError,
  isGone,
  issueBlockedBy,
  openIssuesWithLabel,
  subIssues as readSubIssues,
} from "./GitHub.ts";
import type { Repository } from "./GitHub.ts";
import type { UnknownRepository } from "./GitHub.ts";
import { TreeCheck } from "./TreeCheck.ts";

const workstreamLabel = "mobius:workstream";
const bucketLabel = "mobius:bucket";
const projectLabel = "mobius:project";
const evergreenLabel = "mobius:evergreen";
const maintenanceLabel = "mobius:maintenance";
const skillsLabel = "mobius:skills";
const autopilotLabel = "mobius:autopilot";
const autoMergeLabel = "mobius:auto-merge";
const issuesEndpoint = "issues";
const copyRepairEndpoint = "copy_repair";
const blockersField = "blockers";
const addedCopyLifetimeMinutes = 10;
const creatorMessageAuthor = "Event";

export const WorkstreamIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  labels: Schema.Array(Schema.String),
});

const SubIssue = Schema.Struct({
  id: Schema.Int,
  number: Schema.Int,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  user: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  labels: Schema.Array(
    Schema.Union([Schema.String, Schema.Struct({ name: Schema.optional(Schema.String) })]),
  ),
  repository_url: Schema.optional(Schema.NullOr(Schema.String)),
  issue_dependencies_summary: Schema.optional(
    Schema.NullOr(Schema.Struct({ total_blocked_by: Schema.optional(Schema.Int) })),
  ),
});
type SubIssue = typeof SubIssue.Type;

const OpenWorkstream = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.String,
  labels: Schema.Array(
    Schema.Union([Schema.String, Schema.Struct({ name: Schema.optional(Schema.String) })]),
  ),
});

interface Ref {
  readonly repository: string;
  readonly number: number;
}
interface CopiedBlocker {
  readonly id: number;
  readonly repository: string;
  readonly issue: SubIssue | null;
}
interface CopiedIssue {
  readonly issue: SubIssue;
  readonly repository: string;
  readonly body: string;
  readonly parent: Ref | null;
  readonly bucket: number;
  readonly blockers: ReadonlyArray<CopiedBlocker>;
}
interface Bucket {
  readonly number: number;
  readonly state: string;
  readonly title: string;
}
interface Nested {
  readonly number: number;
  readonly state: string;
}
interface CopiedTree {
  readonly issues: ReadonlyArray<CopiedIssue>;
  readonly buckets: ReadonlyArray<Bucket>;
  readonly nested: ReadonlyArray<Nested>;
}
interface MutableTree {
  readonly issues: Array<CopiedIssue>;
  readonly buckets: Array<Bucket>;
  readonly nested: Array<Nested>;
}
interface Snapshots {
  readonly labels: ReadonlyMap<string, number>;
  readonly blockers: ReadonlyMap<string, number>;
}

const Id = Schema.Struct({ id: Schema.Int });
const Count = Schema.Struct({ count: Schema.Int });
const Found = Schema.Struct({ found: Schema.Int });
const ChangeRow = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  count: Schema.Int,
});
const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });
const NullableId = Schema.NullOr(Schema.Int);
const StoredMetadata = Schema.fromJsonString(
  Schema.Struct({
    github: Schema.Struct({
      labels: Schema.optional(Schema.Array(Schema.String)),
      bucket: Schema.optional(Schema.Int),
    }),
  }),
);
const CopiedRow = Schema.Struct({
  id: Schema.Int,
  state: Schema.String,
  metadata: Schema.String,
});
const TreeNode = Schema.Struct({
  id: Schema.Int,
  workstream: NullableId,
  parent: NullableId,
  metadata: Schema.String,
});
const BlockerRow = Schema.Struct({ id: Schema.Int });
const Creator = Schema.Struct({ number: Schema.Int, title: Schema.String });
const WorkstreamRow = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
});

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const key = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;
const labelNames = (issue: SubIssue) =>
  issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? "")));
const hasLabel = (issue: SubIssue, name: string) => labelNames(issue).includes(name);
const repositoryOfURL = (url: string | null | undefined) => {
  const found = (url ?? "").indexOf("/repos/");
  return found < 0 ? "" : (url ?? "").slice(found + "/repos/".length);
};
const issueRepositoryName = (issue: SubIssue, repository: string) =>
  (issue.repository_url ?? "").toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`)
    ? repository
    : repositoryOfURL(issue.repository_url);
const issueKind = (labels: ReadonlyArray<string>) =>
  labels.includes(projectLabel) ? "project" : "task";
const githubMetadata = (id: number, labels: ReadonlyArray<string>, bucket: number) =>
  JSON.stringify({
    id,
    labels: labels.toSorted(),
    ...(bucket === 0 ? {} : { bucket }),
  });
const withoutWriteMarker = (body: string) => {
  const found = body.indexOf("\n\n<!-- mobius:write ");
  return found < 0 ? body : body.slice(0, found);
};

const decodeIssues = (data: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(SubIssue))(data).pipe(
    Effect.mapError((cause) => new GitHubError({ cause })),
  );

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class CopyTree extends Context.Service<
  CopyTree,
  {
    // syncTrees copies the trees of the open Workstreams of the repository. The mode first also adds the row of each
    // open Workstream issue. The modes refresh and rebuild need the checks hasTree and broken of the caller to be true
    // when the write runs. It tells if it changed the copy.
    readonly syncTrees: (
      repository: string,
      mode: "first" | "refresh" | "rebuild",
      hasTree: boolean,
      broken: boolean,
    ) => Effect.Effect<boolean, DatabaseError | GitHubError | UnknownRepository>;
    // copyTree updates the bucket metadata of the Workstream and adds only the new issues that the Mobius App created
    // for it. The rows that exist keep their parent, Workstream and blockers.
    readonly copyTree: (
      repository: string,
      workstream: number,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
    // copySubtree copies the subtree rooted at the issue root into the Workstream. The rows of other issues stay.
    readonly copySubtree: (
      workstreamRepository: string,
      workstream: number,
      rootRepository: string,
      root: number,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
    // closeRow sets the row of the Workstream to closed, deletes its recurring tasks and MCP servers, and adds the
    // outgoing state change when stateChange is true. When the creator Workstream is open, it also stores a close event
    // for its Lead, with its chat message, in the same transaction.
    readonly closeRow: (
      repository: string,
      number: number,
      reason: string,
      stateChange: boolean,
      at: string,
    ) => Effect.Effect<
      {
        readonly closed: boolean;
        readonly recurring: ReadonlyArray<number>;
        readonly changeId: number;
        readonly creator: number;
        readonly message: number;
      },
      DatabaseError
    >;
    // removeClosedTree takes the tree of the closed Workstream out of issues.
    readonly removeClosedTree: (
      repository: string,
      number: number,
    ) => Effect.Effect<void, DatabaseError>;
    // reopen reopens the Workstream of the issue when its row is closed, or adds its row, copies its tree when copy is
    // true, and adds the outgoing state change. copyFailed is true when the read of the tree failed.
    readonly reopen: (
      repository: string,
      issue: typeof WorkstreamIssue.Type,
      copy: boolean,
    ) => Effect.Effect<
      { readonly reopened: boolean; readonly changeId: number; readonly copyFailed: boolean },
      DatabaseError | UnknownRepository
    >;
    // add adds the row of the open Workstream issue when it has none, and copies its tree when copy is true.
    readonly add: (
      repository: string,
      issue: typeof WorkstreamIssue.Type,
      copy: boolean,
    ) => Effect.Effect<
      { readonly added: boolean; readonly copyFailed: boolean },
      DatabaseError | UnknownRepository
    >;
    // remove deletes the row of the Workstream and its tree, its recurring tasks and its MCP servers.
    readonly remove: (
      repository: string,
      number: number,
    ) => Effect.Effect<
      { readonly deleted: boolean; readonly recurring: ReadonlyArray<number> },
      DatabaseError
    >;
  }
>()("mobius/server/CopyTree") {
  static readonly layer = Layer.effect(
    CopyTree,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const treeCheck = yield* TreeCheck;
      const uiURL = yield* Config.String("MOBIUS_UI_URL").pipe(Config.withDefault(""));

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

      const nowText = Effect.map(DateTime.now, DateTime.formatIso);

      const findWorkstreamID = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });
      const workstreamID = Effect.fn("CopyTree.workstreamID")(function* (
        repository: string,
        number: number,
      ) {
        const found = yield* findWorkstreamID({ repository, number });
        return yield* Option.match(found, {
          onNone: () => Effect.fail(new DatabaseError({ cause: "the Workstream has no row" })),
          onSome: (row) => Effect.succeed(row.id),
        });
      });

      const findSyncCursor = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        Result: Found,
        execute: (row) => sql`SELECT 1 AS found FROM sync_cursors
          WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });
      const deleteSyncCursor = SqlSchema.void({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        execute: (row) =>
          sql`DELETE FROM sync_cursors WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });
      const hasRepositoryTreeIssues = SqlSchema.findAll({
        Request: Schema.String,
        Result: Found,
        execute: (repository) => sql`SELECT 1 AS found FROM issues i
          JOIN workstreams w ON w.id = i.workstream
          WHERE w.repository = ${repository} AND w.state = 'open' LIMIT 1`,
      });
      const listOpenWorkstreamNumbers = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (repository) => sql`SELECT CAST(number AS INTEGER) AS number FROM workstreams
          WHERE repository = ${repository} AND state = 'open' AND number IS NOT NULL ORDER BY number`,
      });

      // Snapshots -----------------------------------------------------------------------------------------------------

      const listLabelChanges = SqlSchema.findAll({
        Request: Schema.Void,
        Result: ChangeRow,
        execute: () => sql`SELECT repository, number, count FROM label_changes`,
      });
      const listBlockerChanges = SqlSchema.findAll({
        Request: Schema.Void,
        Result: ChangeRow,
        execute: () => sql`SELECT repository, number, count FROM blocker_changes`,
      });
      const labelChangesNow = Effect.fn("CopyTree.labelChangesNow")(function* () {
        const labels = new Map<string, number>();
        for (const row of yield* listLabelChanges()) {
          labels.set(key(row.repository, row.number), row.count);
        }
        const blockers = new Map<string, number>();
        for (const row of yield* listBlockerChanges()) {
          blockers.set(key(row.repository, row.number), row.count);
        }
        return { labels, blockers } satisfies Snapshots;
      });
      const getLabelChange = SqlSchema.findOne({
        Request: RepositoryNumber,
        Result: Count,
        execute: (
          row,
        ) => sql`SELECT CAST(COALESCE(MAX(count), 0) AS INTEGER) AS count FROM label_changes
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });
      const getBlockerChange = SqlSchema.findOne({
        Request: RepositoryNumber,
        Result: Count,
        execute: (
          row,
        ) => sql`SELECT CAST(COALESCE(MAX(count), 0) AS INTEGER) AS count FROM blocker_changes
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });
      const getCopiedIssue = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: CopiedRow,
        execute: (row) => sql`SELECT id, state, metadata FROM issues
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });
      const listBlockersOfIssue = SqlSchema.findAll({
        Request: Schema.Int,
        Result: BlockerRow,
        execute: (issue) => sql`SELECT bi.id AS id FROM blockers b
          JOIN issues bi ON bi.id = b.blocker
          WHERE b.issue = ${issue}
          ORDER BY bi.repository, bi.number, bi.id`,
      });

      // restore gives the trees with the copied labels, closed state and blockers of each issue that a local change
      // changed after the snapshot, because the read of GitHub can have the old values.
      const restore = Effect.fn("CopyTree.restore")(function* (
        before: Snapshots,
        trees: ReadonlyArray<CopiedTree>,
      ) {
        const restored: Array<CopiedTree> = [];
        for (const tree of trees) {
          const issues: Array<CopiedIssue> = [];
          for (const copied of tree.issues) {
            const ref = {
              repository: copied.repository.toLowerCase(),
              number: copied.issue.number,
            };
            const labelChanged = yield* getLabelChange(ref);
            const blockerChanged = yield* getBlockerChange(ref);
            const labelsChanged =
              labelChanged.count !== (before.labels.get(key(ref.repository, ref.number)) ?? 0);
            const blockersChanged =
              blockerChanged.count !== (before.blockers.get(key(ref.repository, ref.number)) ?? 0);
            if (!labelsChanged && !blockersChanged) {
              issues.push(copied);
              continue;
            }
            const row = yield* getCopiedIssue({
              repository: copied.repository,
              number: copied.issue.number,
            });
            if (Option.isNone(row)) {
              issues.push(copied);
              continue;
            }
            let issue = copied.issue;
            let blockers = copied.blockers;
            if (labelsChanged) {
              const stored = yield* Schema.decodeUnknownEffect(StoredMetadata)(row.value.metadata);
              issue = {
                ...issue,
                labels: stored.github.labels ?? [],
                state:
                  issue.state === "open" && row.value.state === "closed"
                    ? row.value.state
                    : issue.state,
              };
            }
            if (blockersChanged) {
              const saved = yield* listBlockersOfIssue(row.value.id);
              blockers = saved.map((found) => ({ id: found.id, repository: "", issue: null }));
            }
            issues.push({ ...copied, issue, blockers });
          }
          restored.push({ ...tree, issues });
        }
        return restored;
      });

      // writeRead runs write in a transaction, to store the trees that GitHub gave.
      const writeRead = <A, E, R>(
        before: Snapshots,
        trees: ReadonlyArray<CopiedTree>,
        write: (restored: ReadonlyArray<CopiedTree>) => Effect.Effect<A, E, R>,
      ) =>
        database(
          sql.withTransaction(
            Effect.gen(function* () {
              return yield* write(yield* restore(before, trees));
            }),
          ),
        );

      // GitHub reads --------------------------------------------------------------------------------------------------

      const namedRepository = Effect.fn("CopyTree.namedRepository")(function* (
        name: string,
        from: Repository,
      ) {
        if (sameName(name, from.fullName)) {
          return Option.some(from);
        }
        return yield* github.repository(name).pipe(
          Effect.map(Option.some),
          Effect.catchTag("UnknownRepository", () => Effect.succeed(Option.none<Repository>())),
        );
      });

      const subIssuesOf = Effect.fn("CopyTree.subIssuesOf")(function* (
        from: Repository,
        parent: number,
      ) {
        const found = yield* readSubIssues(from, parent).pipe(
          Effect.catchTag("GitHubError", (error) =>
            isGone(error.cause) ? Effect.succeed([]) : Effect.fail(error),
          ),
        );
        return yield* decodeIssues(found);
      });

      const copyBlockers = Effect.fn("CopyTree.copyBlockers")(function* (
        repository: Repository,
        number: number,
      ) {
        const issues = yield* decodeIssues(yield* issueBlockedBy(repository, number));
        return issues.map((issue): CopiedBlocker => ({
          id: 0,
          repository: issueRepositoryName(issue, repository.fullName),
          issue,
        }));
      });

      const addSubtree: (
        home: Repository,
        repository: Repository,
        workstream: number,
        parent: number,
        parentRef: Ref | null,
        bucket: number,
        tree: MutableTree,
      ) => Effect.Effect<void, GitHubError | DatabaseError> = Effect.fn("CopyTree.addSubtree")(
        function* (home, repository, workstream, parent, parentRef, bucket, tree) {
          const issues = yield* subIssuesOf(repository, parent);
          for (const issue of issues) {
            if (hasLabel(issue, workstreamLabel)) {
              if (parent === workstream && sameName(repository.fullName, home.fullName)) {
                tree.nested.push({ number: issue.number, state: issue.state });
              }
              continue;
            }
            const source = yield* namedRepository(
              repositoryOfURL(issue.repository_url),
              repository,
            );
            if (Option.isSome(source) && hasLabel(issue, bucketLabel)) {
              tree.buckets.push({ number: issue.number, state: issue.state, title: issue.title });
              yield* addSubtree(
                home,
                source.value,
                workstream,
                issue.number,
                parentRef,
                issue.number,
                tree,
              );
              continue;
            }
            const name = issueRepositoryName(issue, repository.fullName);
            const blockers =
              Option.isSome(source) && (issue.issue_dependencies_summary?.total_blocked_by ?? 0) > 0
                ? yield* copyBlockers(source.value, issue.number)
                : [];
            tree.issues.push({
              issue,
              repository: name,
              body: withoutChatLink(
                home.fullName,
                workstream,
                withoutWriteMarker(issue.body ?? ""),
              ),
              parent: parentRef,
              bucket,
              blockers,
            });
            if (Option.isNone(source)) {
              continue;
            }
            yield* addSubtree(
              home,
              source.value,
              workstream,
              issue.number,
              { repository: name, number: issue.number },
              0,
              tree,
            );
          }
        },
      );

      // readTree gives the issues below the Workstream, depth first, with the rules of list_tasks, but with each issue.
      // A nested Workstream and an issue of a repository that the App cannot read are leaves. A bucket is no issue of
      // the tree: its sub-issues have the parent of the bucket.
      const readTree = Effect.fn("CopyTree.readTree")(function* (
        repository: Repository,
        workstream: number,
      ) {
        const tree: MutableTree = { issues: [], buckets: [], nested: [] };
        yield* addSubtree(repository, repository, workstream, workstream, null, 0, tree);
        return tree;
      });

      // Tree writes ---------------------------------------------------------------------------------------------------

      const keepSince = Effect.map(DateTime.now, (now) =>
        DateTime.formatIso(DateTime.subtract(now, { minutes: addedCopyLifetimeMinutes })),
      );

      const deleteUnusedIssues = Effect.gen(function* () {
        yield* sql`UPDATE outgoing_changes SET status = 'refused'
          WHERE status = 'pending' AND issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
        yield* sql`DELETE FROM blockers WHERE issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
        yield* sql`DELETE FROM issues WHERE workstream IS NULL AND triage = 0 AND start_requested_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM blockers WHERE blockers.blocker = issues.id)`;
      });

      const detachTrees = Effect.fn("CopyTree.detachTrees")(function* (repository: string) {
        const since = yield* keepSince;
        yield* sql`DELETE FROM blockers WHERE issue IN (
            SELECT i.id FROM issues i JOIN workstreams w ON w.id = i.workstream
            WHERE w.repository = ${repository} AND w.close_pending = 0
              AND i.number IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1 FROM outgoing_changes c
                  WHERE c.issue = i.id
                    AND ((c.field IN ('create', 'parent') AND c.status = 'pending')
                         OR (c.field = 'parent' AND c.status = 'sent' AND julianday(c.created_at) >= julianday(${since})))
              )
        ) AND NOT EXISTS (
            SELECT 1 FROM outgoing_changes c WHERE c.issue = blockers.issue AND c.field = 'blockers' AND c.status = 'pending'
        )`;
        yield* sql`UPDATE issues SET workstream = NULL, parent = NULL
          WHERE workstream IN (SELECT w.id FROM workstreams w WHERE w.repository = ${repository} AND w.close_pending = 0)
            AND number IS NOT NULL
            AND NOT EXISTS (
                SELECT 1 FROM outgoing_changes c
                WHERE c.issue = issues.id
                  AND ((c.field IN ('create', 'parent') AND c.status = 'pending')
                       OR (c.field = 'parent' AND c.status = 'sent' AND julianday(c.created_at) >= julianday(${since})))
            )`;
      });

      const detachTree = Effect.fn("CopyTree.detachTree")(function* (
        repository: string,
        workstream: number,
      ) {
        const id = yield* findWorkstreamID({ repository, number: workstream });
        if (Option.isNone(id)) {
          return;
        }
        yield* sql`DELETE FROM blockers WHERE issue IN (SELECT i.id FROM issues i WHERE i.workstream = ${id.value.id})
          AND NOT EXISTS (
            SELECT 1 FROM outgoing_changes c WHERE c.issue = blockers.issue AND c.field = 'blockers' AND c.status = 'pending'
          )`;
        yield* sql`UPDATE issues SET workstream = NULL, parent = NULL WHERE workstream = ${id.value.id}`;
      });

      const detachOpenTree = Effect.fn("CopyTree.detachOpenTree")(function* (
        repository: string,
        workstream: number,
      ) {
        const id = yield* findWorkstreamID({ repository, number: workstream });
        if (Option.isNone(id)) {
          return;
        }
        const since = yield* keepSince;
        yield* sql`DELETE FROM blockers WHERE issue IN (
            SELECT i.id FROM issues i
            WHERE i.workstream = ${id.value.id}
              AND i.number IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1 FROM outgoing_changes c
                  WHERE c.issue = i.id
                    AND ((c.field IN ('create', 'parent') AND c.status = 'pending')
                         OR (c.field = 'parent' AND c.status = 'sent' AND julianday(c.created_at) >= julianday(${since})))
              )
        ) AND NOT EXISTS (
            SELECT 1 FROM outgoing_changes c WHERE c.issue = blockers.issue AND c.field = 'blockers' AND c.status = 'pending'
        )`;
        yield* sql`UPDATE issues SET workstream = NULL, parent = NULL
          WHERE issues.workstream = ${id.value.id}
            AND issues.number IS NOT NULL
            AND NOT EXISTS (
                SELECT 1 FROM outgoing_changes c
                WHERE c.issue = issues.id
                  AND ((c.field IN ('create', 'parent') AND c.status = 'pending')
                       OR (c.field = 'parent' AND c.status = 'sent' AND julianday(c.created_at) >= julianday(${since})))
            )`;
      });

      const removeTree = Effect.fn("CopyTree.removeTree")(function* (
        repository: string,
        workstream: number,
      ) {
        yield* detachTree(repository, workstream);
        yield* deleteUnusedIssues;
      });

      // removeClosedTreeRows is removeTree for a Workstream that stays as a closed row. An issue that stays as a blocker
      // keeps the id of that Workstream, so the blocked tasks still show its title.
      const removeClosedTreeRows = Effect.fn("CopyTree.removeClosedTreeRows")(function* (
        repository: string,
        workstream: number,
      ) {
        const id = yield* workstreamID(repository, workstream);
        yield* sql`UPDATE issues SET metadata = json_set(metadata, '$.github.workstream', workstream)
          WHERE workstream = ${id} AND EXISTS (SELECT 1 FROM blockers WHERE blockers.blocker = issues.id)`;
        yield* removeTree(repository, workstream);
      });

      const addCopiedIssueRow = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          title: Schema.String,
          body: Schema.String,
          state: Schema.String,
          author: Schema.String,
          workstream: Schema.Int,
          parent: NullableId,
          kind: Schema.String,
          github: Schema.String,
        }),
        Result: Id,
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
            metadata = json_set(issues.metadata, '$.github', json(json_extract(excluded.metadata, '$.github')))
          RETURNING id`,
      });

      const addBlockerIssueRow = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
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

      const findTreeIssue = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const addBlockerRow = SqlSchema.void({
        Request: Schema.Struct({ issue: Schema.Int, blocker: Schema.Int }),
        execute: (row) =>
          sql`INSERT INTO blockers (issue, blocker) VALUES (${row.issue}, ${row.blocker}) ON CONFLICT DO NOTHING`,
      });

      const blockerIssueID = Effect.fn("CopyTree.blockerIssueID")(function* (
        blocker: CopiedBlocker,
        reuse: boolean,
      ) {
        if (blocker.id !== 0) {
          return blocker.id;
        }
        const found = blocker.issue;
        if (found === null) {
          return yield* new DatabaseError({ cause: "the blocker has no issue" });
        }
        if (reuse) {
          const existing = yield* findTreeIssue({
            repository: blocker.repository,
            number: found.number,
          });
          if (Option.isSome(existing)) {
            return existing.value.id;
          }
        }
        const labels = labelNames(found);
        const added = yield* addBlockerIssueRow({
          repository: blocker.repository,
          number: found.number,
          title: found.title,
          body: found.body ?? "",
          state: found.state,
          author: found.user?.login ?? "",
          kind: issueKind(labels),
          github: githubMetadata(found.id, labels, 0),
        });
        return added.id;
      });

      // addBlockers adds the blockers of the issue. A blocker with no row gets a row with no Workstream. reuse keeps the
      // row of a blocker that exists.
      const addBlockers = Effect.fn("CopyTree.addBlockers")(function* (
        issue: number,
        blockers: ReadonlyArray<CopiedBlocker>,
        reuse: boolean,
      ) {
        for (const blocker of blockers) {
          const blockerID = yield* blockerIssueID(blocker, reuse);
          yield* addBlockerRow({ issue, blocker: blockerID });
        }
      });

      const hasPendingBlockersChange = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Found,
        execute: (issue) => sql`SELECT 1 AS found FROM outgoing_changes
          WHERE issue = ${issue} AND field = ${blockersField} AND status = 'pending'`,
      });

      const addCopiedRow = Effect.fn("CopyTree.addCopiedRow")(function* (
        workstream: number,
        parent: number | null,
        copied: CopiedIssue,
      ) {
        const labels = labelNames(copied.issue);
        const added = yield* addCopiedIssueRow({
          repository: copied.repository,
          number: copied.issue.number,
          title: copied.issue.title,
          body: copied.body,
          state: copied.issue.state,
          author: copied.issue.user?.login ?? "",
          workstream,
          parent,
          kind: issueKind(labels),
          github: githubMetadata(copied.issue.id, labels, copied.bucket),
        });
        return added.id;
      });

      // addCopiedIssue writes the row of the issue in the tree of the Workstream, and its blockers.
      const addCopiedIssue = Effect.fn("CopyTree.addCopiedIssue")(function* (
        workstream: number,
        parent: number | null,
        copied: CopiedIssue,
      ) {
        const id = yield* addCopiedRow(workstream, parent, copied);
        if ((yield* hasPendingBlockersChange(id)).length > 0) {
          return id;
        }
        yield* sql`DELETE FROM blockers WHERE issue = ${id}`;
        yield* addBlockers(id, copied.blockers, false);
        return id;
      });

      const setCopiedTreeData = Effect.fn("CopyTree.setCopiedTreeData")(function* (
        id: number,
        tree: CopiedTree,
      ) {
        const buckets = JSON.stringify(tree.buckets);
        const nested = JSON.stringify(tree.nested);
        yield* sql`UPDATE workstreams
          SET metadata = json_set(metadata, '$.github', json(json_set(coalesce(json_extract(metadata, '$.github'), json_object()),
              '$.buckets', json((
                  SELECT json_group_array(json(entry)) FROM (
                      SELECT n.value AS entry FROM json_each(${buckets}) n
                      UNION ALL
                      SELECT p.value FROM json_each(workstreams.metadata, '$.github.buckets') p
                      WHERE json_extract(p.value, '$.pending') = 1
                        AND NOT EXISTS (SELECT 1 FROM json_each(${buckets}) n
                                        WHERE json_extract(n.value, '$.number') = json_extract(p.value, '$.number')))
              )),
              '$.nested', json(${nested}))))
          WHERE id = ${id}`;
      });

      // addTree writes the issues and the buckets of tree as the tree of the Workstream. The caller removes the issues
      // that leave the tree.
      const addTree = Effect.fn("CopyTree.addTree")(function* (
        repository: string,
        workstream: number,
        tree: CopiedTree,
      ) {
        const id = yield* workstreamID(repository, workstream);
        const ids = new Map<string, number>();
        for (const copied of tree.issues) {
          const parent =
            copied.parent === null
              ? null
              : (ids.get(key(copied.parent.repository, copied.parent.number)) ?? null);
          const issueID = yield* addCopiedIssue(id, parent, copied);
          ids.set(key(copied.repository, copied.issue.number), issueID);
        }
        yield* setCopiedTreeData(id, tree);
      });

      const replaceTree = Effect.fn("CopyTree.replaceTree")(function* (
        repository: string,
        workstream: number,
        tree: CopiedTree,
      ) {
        yield* detachOpenTree(repository, workstream);
        yield* addTree(repository, workstream, tree);
        yield* deleteUnusedIssues;
      });

      const refreshCopiedTrees = Effect.fn("CopyTree.refreshCopiedTrees")(function* (
        repository: string,
        numbers: ReadonlyArray<number>,
        trees: ReadonlyArray<CopiedTree>,
      ) {
        for (const [index, number] of numbers.entries()) {
          const id = yield* findWorkstreamID({ repository, number });
          const tree = trees[index];
          if (Option.isNone(id) || tree === undefined) {
            continue;
          }
          for (const copied of tree.issues) {
            const labels = labelNames(copied.issue).toSorted();
            yield* sql`UPDATE issues
              SET author = ${copied.issue.user?.login ?? ""},
                  metadata = json_set(issues.metadata, '$.github', json(json_set(coalesce(json_extract(issues.metadata, '$.github'), json_object()),
                      '$.id', ${copied.issue.id}, '$.labels', json(${JSON.stringify(labels)}))))
              WHERE issues.repository = ${copied.repository} AND issues.number = ${copied.issue.number}`;
          }
          yield* setCopiedTreeData(id.value.id, tree);
        }
      });

      const findTreeNode = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: TreeNode,
        execute: (row) => sql`SELECT id, workstream, parent, metadata FROM issues
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setIssueBucket = Effect.fn("CopyTree.setIssueBucket")(function* (
        id: number,
        bucket: number,
      ) {
        if (bucket === 0) {
          yield* sql`UPDATE issues SET metadata = json_remove(metadata, '$.github.bucket') WHERE id = ${id}`;
          return;
        }
        yield* sql`UPDATE issues SET metadata = json_set(metadata, '$.github.bucket', ${bucket}) WHERE id = ${id}`;
      });

      const addNewCopiedIssue = Effect.fn("CopyTree.addNewCopiedIssue")(function* (
        workstream: number,
        parent: number | null,
        copied: CopiedIssue,
      ) {
        const id = yield* addCopiedRow(workstream, parent, copied);
        yield* addBlockers(id, copied.blockers, true);
        return id;
      });

      // addCreatedTreeIssues updates the bucket metadata and adds only the new issues that the Mobius App created.
      const addCreatedTreeIssues = Effect.fn("CopyTree.addCreatedTreeIssues")(function* (
        repository: string,
        workstream: number,
        tree: CopiedTree,
        appAdded: ReadonlySet<string>,
      ) {
        const wsID = yield* workstreamID(repository, workstream);
        const ids = new Map<string, number>();
        for (const copied of tree.issues) {
          const ref = key(copied.repository, copied.issue.number);
          const existing = yield* findTreeNode({
            repository: copied.repository,
            number: copied.issue.number,
          });
          if (Option.isSome(existing) && existing.value.workstream !== null) {
            if (existing.value.workstream === wsID) {
              ids.set(ref, existing.value.id);
              if (existing.value.parent === null) {
                const stored = yield* Schema.decodeUnknownEffect(StoredMetadata)(
                  existing.value.metadata,
                ).pipe(Effect.option);
                if (Option.isSome(stored) && (stored.value.github.bucket ?? 0) !== copied.bucket) {
                  yield* setIssueBucket(existing.value.id, copied.bucket);
                }
              }
            }
            continue;
          }
          if (!appAdded.has(ref)) {
            continue;
          }
          let parent: number | null = null;
          if (copied.parent !== null) {
            const found = ids.get(key(copied.parent.repository, copied.parent.number));
            if (found === undefined) {
              continue;
            }
            parent = found;
          }
          ids.set(ref, yield* addNewCopiedIssue(wsID, parent, copied));
        }
        yield* setCopiedTreeData(wsID, tree);
      });

      const copyTree = Effect.fn("CopyTree.copyTree")(function* (
        repositoryName: string,
        workstream: number,
      ) {
        const repository = yield* github.repository(repositoryName);
        const before = yield* database(labelChangesNow());
        const tree = yield* readTree(repository, workstream);
        const added = yield* treeCheck.appAddedIssues(
          repositoryName,
          workstream,
          tree.issues.map((copied) => ({
            repository: copied.repository,
            number: copied.issue.number,
            author: copied.issue.user?.login ?? "",
            parentRepository: copied.parent?.repository ?? "",
            parentNumber: copied.parent?.number ?? 0,
            bucket: copied.bucket,
          })),
        );
        const appAdded = new Set(added.map((found) => key(found.repository, found.number)));
        yield* writeRead(before, [tree], ([restored]) =>
          restored === undefined
            ? Effect.void
            : addCreatedTreeIssues(repositoryName, workstream, restored, appAdded),
        );
      });

      const copySubtree = Effect.fn("CopyTree.copySubtree")(function* (
        workstreamRepository: string,
        workstream: number,
        rootRepository: string,
        root: number,
      ) {
        const repository = yield* github.repository(workstreamRepository);
        const before = yield* database(labelChangesNow());
        const tree = yield* readTree(repository, workstream);
        const target = key(rootRepository, root);
        const inSubtree = new Set<string>();
        for (const copied of tree.issues) {
          const ref = key(copied.repository, copied.issue.number);
          if (
            ref === target ||
            (copied.parent !== null &&
              inSubtree.has(key(copied.parent.repository, copied.parent.number)))
          ) {
            inSubtree.add(ref);
          }
        }
        yield* writeRead(before, [tree], ([restored]) =>
          Effect.gen(function* () {
            if (restored === undefined) {
              return;
            }
            const wsID = yield* workstreamID(repository.fullName, workstream);
            const ids = new Map<string, number>();
            for (const copied of restored.issues) {
              const ref = key(copied.repository, copied.issue.number);
              const existing = yield* findTreeNode({
                repository: copied.repository,
                number: copied.issue.number,
              });
              const stored = Option.isSome(existing);
              if (!inSubtree.has(ref)) {
                if (stored && existing.value.workstream === wsID) {
                  ids.set(ref, existing.value.id);
                }
                continue;
              }
              if (stored && existing.value.workstream !== null) {
                ids.set(ref, existing.value.id);
                continue;
              }
              let parent: number | null = null;
              if (copied.parent !== null) {
                const found = ids.get(key(copied.parent.repository, copied.parent.number));
                if (found === undefined) {
                  continue;
                }
                parent = found;
              }
              if (stored) {
                yield* sql`UPDATE issues SET workstream = ${wsID}, parent = ${parent} WHERE id = ${existing.value.id}`;
                if (copied.bucket !== 0) {
                  yield* setIssueBucket(existing.value.id, copied.bucket);
                }
                yield* addBlockers(existing.value.id, copied.blockers, true);
                ids.set(ref, existing.value.id);
                continue;
              }
              ids.set(ref, yield* addNewCopiedIssue(wsID, parent, copied));
            }
            yield* setCopiedTreeData(wsID, restored);
          }),
        );
      });

      // Sync ----------------------------------------------------------------------------------------------------------

      const syncFirst = Effect.fn("CopyTree.syncFirst")(function* (repository: Repository) {
        const before = yield* database(labelChangesNow());
        const issues = yield* openIssuesWithLabel(repository, workstreamLabel);
        const workstreams = yield* Schema.decodeUnknownEffect(Schema.Array(OpenWorkstream))(
          issues,
        ).pipe(Effect.mapError((cause) => new GitHubError({ cause })));
        const trees: Array<CopiedTree> = [];
        for (const issue of workstreams) {
          trees.push(yield* readTree(repository, issue.number));
        }
        return yield* writeRead(before, trees, () =>
          Effect.gen(function* () {
            if (
              (yield* findSyncCursor({ repository: repository.fullName, endpoint: issuesEndpoint }))
                .length > 0
            ) {
              return false;
            }
            yield* detachTrees(repository.fullName);
            for (const [index, issue] of workstreams.entries()) {
              const tree = trees[index];
              yield* addWorkstreamRow(repository.fullName, {
                number: issue.number,
                title: issue.title,
                body: issue.body ?? "",
                createdAt: issue.created_at,
                labels: issue.labels.map((label) =>
                  typeof label === "string" ? label : (label.name ?? ""),
                ),
              });
              if (tree !== undefined) {
                yield* addTree(repository.fullName, issue.number, tree);
              }
            }
            yield* deleteUnusedIssues;
            yield* deleteSyncCursor({
              repository: repository.fullName,
              endpoint: copyRepairEndpoint,
            });
            return true;
          }),
        );
      });

      const syncAgain = Effect.fn("CopyTree.syncAgain")(function* (
        repository: Repository,
        mode: "refresh" | "rebuild",
        hasTree: boolean,
        broken: boolean,
      ) {
        const before = yield* database(labelChangesNow());
        const numbers = (yield* database(listOpenWorkstreamNumbers(repository.fullName))).map(
          (row) => row.number,
        );
        const trees: Array<CopiedTree> = [];
        for (const number of numbers) {
          trees.push(yield* readTree(repository, number));
        }
        return yield* writeRead(before, trees, (restored) =>
          Effect.gen(function* () {
            const has = (yield* hasRepositoryTreeIssues(repository.fullName)).length > 0;
            const isBroken =
              (yield* findSyncCursor({
                repository: repository.fullName,
                endpoint: copyRepairEndpoint,
              })).length > 0;
            if (has !== hasTree || isBroken !== broken) {
              return false;
            }
            if (mode === "refresh") {
              yield* refreshCopiedTrees(repository.fullName, numbers, restored);
            } else {
              yield* detachTrees(repository.fullName);
              for (const [index, number] of numbers.entries()) {
                const tree = restored[index];
                if (tree !== undefined) {
                  yield* addTree(repository.fullName, number, tree);
                }
              }
              yield* deleteUnusedIssues;
            }
            yield* deleteSyncCursor({
              repository: repository.fullName,
              endpoint: copyRepairEndpoint,
            });
            return true;
          }),
        );
      });

      const syncTrees = Effect.fn("CopyTree.syncTrees")(function* (
        repositoryName: string,
        mode: "first" | "refresh" | "rebuild",
        hasTree: boolean,
        broken: boolean,
      ) {
        const repository = yield* github.repository(repositoryName);
        return mode === "first"
          ? yield* syncFirst(repository)
          : yield* syncAgain(repository, mode, hasTree, broken);
      });

      // Workstream rows -----------------------------------------------------------------------------------------------

      const addOutgoingChange = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          at: Schema.String,
        }),
        Result: Id,
        execute: (
          row,
        ) => sql`INSERT INTO outgoing_changes (integration, repository, number, workstream, issue, reply_to, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, NULL, NULL, NULL, ${row.field}, NULL, 'pending', ${row.at})
          RETURNING id`,
      });
      const addFieldChange = Effect.fn("CopyTree.addFieldChange")(function* (
        repository: string,
        number: number,
        field: string,
      ) {
        const added = yield* addOutgoingChange({
          repository,
          number,
          field,
          at: yield* nowText,
        });
        return added.id;
      });

      const addWorkstream = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          title: Schema.String,
          body: Schema.String,
          createdAt: Schema.String,
          evergreen: Schema.Boolean,
          maintenance: Schema.Boolean,
          skills: Schema.Boolean,
        }),
        Result: Id,
        execute: (
          row,
        ) => sql`INSERT INTO workstreams (repository, number, title, body, state, created_at, autopilot, auto_merge, evergreen, maintenance, skills)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, 'open', ${row.createdAt}, 0, 0,
                  ${row.evergreen ? 1 : 0}, ${row.maintenance ? 1 : 0}, ${row.skills ? 1 : 0})
          ON CONFLICT (repository, number) DO NOTHING
          RETURNING id`,
      });

      // addWorkstreamRow inserts the row of the Workstream issue when it has none. A maintenance Workstream is
      // evergreen, because Mobius manages it. When it adds the row, it also adds an outgoing change for each level label
      // that the issue has, so the issue loses the label, and for the evergreen label that a maintenance Workstream
      // lacks. It tells if it added the row.
      const addWorkstreamRow = Effect.fn("CopyTree.addWorkstreamRow")(function* (
        repository: string,
        issue: typeof WorkstreamIssue.Type,
      ) {
        const maintenance = issue.labels.includes(maintenanceLabel);
        const added = yield* addWorkstream({
          repository,
          number: issue.number,
          title: issue.title,
          body: withoutChatLink(repository, issue.number, issue.body),
          createdAt: issue.createdAt,
          evergreen: issue.labels.includes(evergreenLabel) || maintenance,
          maintenance,
          skills: issue.labels.includes(skillsLabel),
        });
        if (added.length === 0) {
          return false;
        }
        const fields: Array<string> = [];
        if (issue.labels.includes(autopilotLabel)) {
          fields.push("autopilot");
        }
        if (issue.labels.includes(autoMergeLabel)) {
          fields.push("auto_merge");
        }
        if (maintenance && !issue.labels.includes(evergreenLabel)) {
          fields.push("evergreen");
        }
        for (const field of fields) {
          yield* addFieldChange(repository, issue.number, field);
        }
        return true;
      });

      const childIDs = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Id,
        execute: (parent) => sql`SELECT id FROM issues WHERE parent = ${parent}`,
      });

      const detachIssueNode = Effect.fn("CopyTree.detachIssueNode")(function* (
        repository: string,
        number: number,
        cleanup: boolean,
      ) {
        const node = yield* findTreeNode({ repository, number });
        if (Option.isNone(node)) {
          return;
        }
        const order = [node.value.id];
        const seen = new Set(order);
        for (let index = 0; index < order.length; index++) {
          const children = yield* childIDs(order[index] ?? 0);
          for (const child of children) {
            if (!seen.has(child.id)) {
              seen.add(child.id);
              order.push(child.id);
            }
          }
        }
        for (const id of order) {
          yield* sql`UPDATE issues SET workstream = NULL, parent = NULL, metadata = json_remove(metadata, '$.github.bucket')
            WHERE id = ${id}`;
        }
        if (cleanup) {
          yield* deleteUnusedIssues;
        }
      });

      const deleteRecurringTasks = Effect.fn("CopyTree.deleteRecurringTasks")(function* (
        repository: string,
        workstream: number,
      ) {
        const tasks = yield* SqlSchema.findAll({
          Request: RepositoryNumber,
          Result: Id,
          execute: (row) => sql`SELECT id FROM recurring_tasks
            WHERE repository = ${row.repository} AND workstream = ${row.number} ORDER BY id`,
        })({ repository, number: workstream });
        yield* sql`DELETE FROM recurring_task_runs
          WHERE recurring_task IN (SELECT id FROM recurring_tasks WHERE repository = ${repository} AND workstream = ${workstream})`;
        yield* sql`DELETE FROM recurring_tasks WHERE repository = ${repository} AND workstream = ${workstream}`;
        return tasks.map((task) => task.id);
      });

      const deleteMcpServers = (repository: string, workstream: number) =>
        sql`DELETE FROM workstream_mcp_servers WHERE repository = ${repository} AND workstream = ${workstream}`;

      const closeWorkstreamRows = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Id,
        execute: (
          row,
        ) => sql`UPDATE workstreams SET state = 'closed', close_pending = 1, finished_at = NULL
          WHERE repository = ${row.repository} AND number = ${row.number} AND state != 'closed'
          RETURNING id`,
      });
      const findOpenCreator = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Creator,
        execute: (row) => sql`SELECT CAST(creator.number AS INTEGER) AS number, child.title AS title
          FROM workstreams child
          JOIN workstreams creator ON creator.repository = child.repository AND creator.number = child.creator_workstream
          WHERE child.repository = ${row.repository} AND child.number = ${row.number} AND creator.state = 'open'`,
      });
      const addChatMessage = SqlSchema.findOne({
        Request: Schema.Struct({
          organization: Schema.String,
          repository: Schema.String,
          workstream: Schema.Int,
          time: Schema.String,
          text: Schema.String,
          links: Schema.String,
        }),
        Result: Id,
        execute: (
          row,
        ) => sql`INSERT INTO chat_messages (organization, repository, workstream, author, time, text, browser_id,
                                     inbox_items, voice, voice_seconds, selections, display_only, links)
          VALUES (${row.organization}, ${row.repository}, ${row.workstream}, ${creatorMessageAuthor}, ${row.time}, ${row.text},
                  NULL, '[]', 0, 0, '[]', 0, ${row.links})
          RETURNING id`,
      });
      const addLeadEvent = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          workstream: Schema.Int,
          kind: Schema.String,
          payload: Schema.String,
          time: Schema.String,
          message: Schema.Int,
        }),
        execute: (
          row,
        ) => sql`INSERT INTO lead_events (repository, workstream, issue_repository, issue, kind, payload, time, chat_message, comment, review)
          VALUES (${row.repository}, ${row.workstream}, '', NULL, ${row.kind}, ${row.payload}, ${row.time}, ${row.message}, NULL, NULL)`,
      });

      const closeRow = Effect.fn("CopyTree.closeRow")(function* (
        repository: string,
        number: number,
        reason: string,
        stateChange: boolean,
        at: string,
      ) {
        return yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const updated = yield* closeWorkstreamRows({ repository, number });
              if (updated.length === 0) {
                return { closed: false, recurring: [], changeId: 0, creator: 0, message: 0 };
              }
              const recurring = yield* deleteRecurringTasks(repository, number);
              yield* deleteMcpServers(repository, number);
              const changeId = stateChange ? yield* addFieldChange(repository, number, "state") : 0;
              const creator = yield* findOpenCreator({ repository, number });
              if (Option.isNone(creator)) {
                return { closed: true, recurring, changeId, creator: 0, message: 0 };
              }
              const name = `#${number} "${creator.value.title}"`;
              const text = `${at} close of Workstream ${name} that you created: ${reason}.`;
              const links = JSON.stringify([
                { text: name, kind: "workstream", repository, number, name: "" },
              ]);
              const message = yield* addChatMessage({
                organization: repository.split("/")[0] ?? "",
                repository,
                workstream: creator.value.number,
                time: yield* nowText,
                text,
                links,
              });
              yield* addLeadEvent({
                repository,
                workstream: creator.value.number,
                kind: "workstream_closed",
                payload: text,
                time: yield* nowText,
                message: message.id,
              });
              return {
                closed: true,
                recurring,
                changeId,
                creator: creator.value.number,
                message: message.id,
              };
            }),
          ),
        );
      });

      const removeClosedTree = Effect.fn("CopyTree.removeClosedTree")(function* (
        repository: string,
        number: number,
      ) {
        yield* database(sql.withTransaction(removeClosedTreeRows(repository, number)));
      });

      const getWorkstream = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: WorkstreamRow,
        execute: (row) => sql`SELECT title, body, state FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const changedRows = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          title: Schema.String,
          body: Schema.String,
          createdAt: Schema.String,
          fill: Schema.Boolean,
        }),
        Result: Id,
        execute: (row) =>
          row.fill
            ? sql`UPDATE workstreams SET title = ${row.title}, body = ${row.body}, created_at = ${row.createdAt},
                  state = 'open', close_pending = 0, finished_at = NULL
                WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'closed' RETURNING id`
            : sql`UPDATE workstreams SET state = 'open', close_pending = 0, finished_at = NULL
                WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'closed' RETURNING id`,
      });

      // reopenRows is the write of reopen in the transaction. It tells the id of the outgoing state change, or 0 when it
      // changed nothing.
      const reopenRows = Effect.fn("CopyTree.reopenRows")(function* (
        repository: string,
        issue: typeof WorkstreamIssue.Type,
      ) {
        const row = yield* getWorkstream({ repository, number: issue.number });
        if (Option.isNone(row)) {
          if (!(yield* addWorkstreamRow(repository, issue))) {
            return 0;
          }
          return yield* addFieldChange(repository, issue.number, "state");
        }
        if (row.value.state !== "closed") {
          return 0;
        }
        const updated = yield* changedRows({
          repository,
          number: issue.number,
          title: issue.title,
          body: withoutChatLink(repository, issue.number, issue.body),
          createdAt: issue.createdAt,
          fill: row.value.body === "",
        });
        if (updated.length === 0) {
          return 0;
        }
        yield* detachIssueNode(repository, issue.number, false);
        return yield* addFieldChange(repository, issue.number, "state");
      });

      const reopen = Effect.fn("CopyTree.reopen")(function* (
        repositoryName: string,
        issue: typeof WorkstreamIssue.Type,
        copy: boolean,
      ) {
        const stored = yield* database(
          getWorkstream({ repository: repositoryName, number: issue.number }),
        );
        if (Option.isSome(stored) && stored.value.state !== "closed") {
          return { reopened: false, changeId: 0, copyFailed: false };
        }
        let changeId = 0;
        let copyFailed = false;
        const plain = database(
          sql.withTransaction(
            Effect.gen(function* () {
              changeId = yield* reopenRows(repositoryName, issue);
              yield* deleteUnusedIssues;
            }),
          ),
        );
        if (!copy) {
          yield* plain;
          return { reopened: changeId !== 0, changeId, copyFailed };
        }
        const repository = yield* github.repository(repositoryName);
        const before = yield* database(labelChangesNow());
        const tree = yield* readTree(repository, issue.number).pipe(
          Effect.tapError((error) =>
            Effect.logWarning(`copy the Workstream ${repositoryName}#${issue.number}`, error),
          ),
          Effect.option,
        );
        if (Option.isNone(tree)) {
          copyFailed = true;
          yield* plain;
          return { reopened: changeId !== 0, changeId, copyFailed };
        }
        yield* writeRead(before, [tree.value], ([restored]) =>
          Effect.gen(function* () {
            changeId = yield* reopenRows(repositoryName, issue);
            if (changeId !== 0 && restored !== undefined) {
              yield* replaceTree(repositoryName, issue.number, restored);
            }
          }),
        );
        return { reopened: changeId !== 0, changeId, copyFailed };
      });

      const add = Effect.fn("CopyTree.add")(function* (
        repositoryName: string,
        issue: typeof WorkstreamIssue.Type,
        copy: boolean,
      ) {
        let added = false;
        let copyFailed = false;
        const plain = database(
          sql.withTransaction(
            Effect.gen(function* () {
              added = yield* addWorkstreamRow(repositoryName, issue);
              yield* detachIssueNode(repositoryName, issue.number, true);
            }),
          ),
        );
        if (!copy) {
          yield* plain;
          return { added, copyFailed };
        }
        const repository = yield* github.repository(repositoryName);
        const before = yield* database(labelChangesNow());
        const tree = yield* readTree(repository, issue.number).pipe(
          Effect.tapError((error) =>
            Effect.logWarning(`copy the Workstream ${repositoryName}#${issue.number}`, error),
          ),
          Effect.option,
        );
        if (Option.isNone(tree)) {
          copyFailed = true;
          yield* plain;
          return { added, copyFailed };
        }
        yield* writeRead(before, [tree.value], ([restored]) =>
          Effect.gen(function* () {
            added = yield* addWorkstreamRow(repositoryName, issue);
            yield* detachIssueNode(repositoryName, issue.number, false);
            if (restored !== undefined) {
              yield* replaceTree(repositoryName, issue.number, restored);
            }
          }),
        );
        return { added, copyFailed };
      });

      const remove = Effect.fn("CopyTree.remove")(function* (repository: string, number: number) {
        return yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* removeTree(repository, number);
              const deleted = yield* SqlSchema.findAll({
                Request: RepositoryNumber,
                Result: Id,
                execute: (row) => sql`DELETE FROM workstreams
                  WHERE repository = ${row.repository} AND number = ${row.number} RETURNING id`,
              })({ repository, number });
              if (deleted.length === 0) {
                return { deleted: false, recurring: [] };
              }
              const recurring = yield* deleteRecurringTasks(repository, number);
              yield* deleteMcpServers(repository, number);
              return { deleted: true, recurring };
            }),
          ),
        );
      });

      return CopyTree.of({
        syncTrees,
        copyTree,
        copySubtree,
        closeRow,
        removeClosedTree,
        reopen,
        add,
        remove,
      });
    }),
  );
}
