import { Context, DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  GitHub,
  GitHubError,
  isGone,
  issueBlockedBy,
  issueFields,
  subIssues as readSubIssues,
  treeEventRepository,
  treeEvents,
} from "./GitHub.ts";
import type { Repository, TreeEvent, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";
import { CopyState } from "./CopyState.ts";
import { AddedByAppIssue, AddedSubIssue } from "./api/TreeCheck.ts";

const workstreamLabel = "mobius:workstream";
const bucketLabel = "mobius:bucket";
const parentField = "parent";
const blockersField = "blockers";
const addedChange = "added";
const removedChange = "removed";
const readsAtOnce = 8;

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
  sub_issues_summary: Schema.optional(
    Schema.NullOr(Schema.Struct({ total: Schema.optional(Schema.Int) })),
  ),
  issue_dependencies_summary: Schema.optional(
    Schema.NullOr(Schema.Struct({ total_blocked_by: Schema.optional(Schema.Int) })),
  ),
});
type SubIssue = typeof SubIssue.Type;

const Bucket = Schema.Struct({
  number: Schema.optional(Schema.Int),
  state: Schema.String,
  pending: Schema.optional(Schema.Boolean),
});
const Buckets = Schema.fromJsonString(Schema.Array(Bucket));
const Nested = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ number: Schema.Int, state: Schema.String })),
);
const IssueMetadata = Schema.fromJsonString(
  Schema.Struct({ github: Schema.Struct({ bucket: Schema.optional(Schema.Int) }) }),
);

interface FoundBucket {
  readonly number: number;
  readonly state: string;
  readonly title: string;
}
interface FoundNested {
  readonly number: number;
  readonly state: string;
}
interface Leaves {
  readonly buckets: Array<FoundBucket>;
  readonly nested: Array<FoundNested>;
}
interface SubIssueAt {
  readonly issue: SubIssue;
  readonly from: Repository;
  readonly bucket: number;
}
interface BlockerInfo {
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly author: string;
  readonly workstreamValid: boolean;
  readonly triage: boolean;
}
interface ParentFound {
  readonly event: TreeEvent;
  readonly repository: string;
  readonly number: number;
}
interface MissingFound extends ParentFound {
  readonly change: string;
}
type EventsOf = (
  repository: Repository,
  number: number,
) => Effect.Effect<ReadonlyArray<TreeEvent>, GitHubError>;

const appLogin = (slug: string) => `${slug}[bot]`;
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ref = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;
const labelNames = (issue: SubIssue) =>
  issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? "")));
const hasLabel = (issue: SubIssue, name: string) => labelNames(issue).includes(name);
const repositoryOfURL = (url: string | null | undefined) => {
  const found = (url ?? "").indexOf("/repos/");
  return found < 0 ? "" : (url ?? "").slice(found + "/repos/".length);
};
// issueRepositoryName gives the full name of the repository of the issue. It gives repository for an issue of
// repository.
const issueRepositoryName = (issue: SubIssue, repository: string) =>
  (issue.repository_url ?? "").toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`)
    ? repository
    : repositoryOfURL(issue.repository_url);
const hasNoSubIssues = (issue: SubIssue) => issue.sub_issues_summary?.total === 0;
const newest = <A>(events: ReadonlyArray<A>) => events.toReversed();

const Id = Schema.Struct({ id: Schema.Int });
const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });
const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const decodeIssues = (data: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(SubIssue))(data).pipe(
    Effect.mapError((cause) => new GitHubError({ cause })),
  );

const newestEvent = (events: ReadonlyArray<TreeEvent>, match: (event: TreeEvent) => boolean) =>
  Option.fromNullishOr(newest(events).find(match));

const eventsReader = () => {
  const cache = new Map<string, ReadonlyArray<TreeEvent>>();
  const eventsOf: EventsOf = Effect.fn("TreeCheck.eventsOf")(function* (repo, number) {
    const key = ref(repo.fullName, number);
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const events = yield* treeEvents(repo, number);
    cache.set(key, events);
    return events;
  });
  // A failed read is not cached, so eventsOf reads it again and gives its error.
  const loadEvents = Effect.fn("TreeCheck.loadEvents")(function* (
    repo: Repository,
    numbers: ReadonlyArray<number>,
  ) {
    const missing = numbers.filter((number) => !cache.has(ref(repo.fullName, number)));
    yield* Effect.forEach(
      missing,
      (number) =>
        treeEvents(repo, number).pipe(
          Effect.tap((events) => Effect.sync(() => cache.set(ref(repo.fullName, number), events))),
          Effect.ignore,
        ),
      { concurrency: readsAtOnce, discard: true },
    );
  });
  return { eventsOf, loadEvents };
};

const decodeStored = <A, I>(schema: Schema.Codec<A, I>, text: string) =>
  Schema.decodeUnknownEffect(schema)(text).pipe(
    Effect.mapError((cause) => new DatabaseError({ cause })),
  );
const byNumber = (a: { readonly number?: number }, b: { readonly number?: number }) =>
  (a.number ?? 0) - (b.number ?? 0);

const newestBlockerEvent = (
  events: ReadonlyArray<TreeEvent>,
  kind: string,
  issueRepo: string,
  blockerRef: string,
) =>
  newestEvent(
    events,
    (event) =>
      event.event === kind &&
      event.blocked_by != null &&
      ref(treeEventRepository(event.blocked_by, issueRepo), event.blocked_by.number) === blockerRef,
  );

export class TreeCheck extends Context.Service<
  TreeCheck,
  {
    // check reads the sub-issues and the blockers of the open nodes of each copied Workstream of repository, records
    // the incoming changes for the differences from GitHub, syncs the bucket and nested Workstream data, and consumes
    // the matching tree own writes. forceWalk holds issues that the walk reads although they are closed. It gives the
    // repositories of the added incoming changes. A failed read ends the check with the repositories found so far.
    readonly check: (
      repository: string,
      forceWalk: ReadonlyArray<typeof RepositoryNumber.Type>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    // addedSubIssues gives the open sub-issues of the issue parent of from, and of each bucket in it, that no tree
    // holds and whose newest add as a sub-issue has an event. repository is the repository of the Workstream.
    readonly addedSubIssues: (
      repository: string,
      workstream: number,
      from: string,
      parent: number,
    ) => Effect.Effect<
      ReadonlyArray<typeof AddedSubIssue.Type>,
      DatabaseError | GitHubError | UnknownRepository
    >;
    // appAddedIssues gives the issues of issues that a Mobius App added to the tree of the Workstream. An issue that
    // has a Workstream row is not read.
    readonly appAddedIssues: (
      repository: string,
      workstream: number,
      issues: ReadonlyArray<typeof AddedByAppIssue.Type>,
    ) => Effect.Effect<
      ReadonlyArray<typeof RepositoryNumber.Type>,
      DatabaseError | GitHubError | UnknownRepository
    >;
  }
>()("mobius/server/TreeCheck") {
  static readonly layer = Layer.effect(
    TreeCheck,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const copyState = yield* CopyState;

      const findWorkstreams = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (repository) => sql`
          SELECT CAST(number AS INTEGER) AS number FROM workstreams
          WHERE state = 'open' AND number IS NOT NULL AND repository = ${repository}
          ORDER BY number DESC`,
      });

      const TreeRow = Schema.Struct({
        id: Schema.Int,
        parent: Schema.NullOr(Schema.Int),
        number: Schema.Int,
        issueRepository: Schema.String,
        metadata: Schema.String,
      });
      const findTree = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: TreeRow,
        execute: (row) => sql`
          SELECT i.id, i.parent, CAST(coalesce(i.number, 0) AS INTEGER) AS number,
                 i.repository AS issueRepository, i.metadata
          FROM issues i JOIN workstreams w ON w.id = i.workstream
          WHERE w.repository = ${row.repository} AND w.number = ${row.number}
          ORDER BY i.number, i.id`,
      });

      const BlockerRow = Schema.Struct({
        issue: Schema.Int,
        blockerRepository: Schema.String,
        number: Schema.Int,
        title: Schema.String,
        state: Schema.String,
        author: Schema.String,
        workstream: Schema.NullOr(Schema.Int),
        triage: Schema.BooleanFromBit,
      });
      const findBlockers = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: BlockerRow,
        execute: (row) => sql`
          SELECT b.issue, bi.repository AS blockerRepository, CAST(bi.number AS INTEGER) AS number,
                 bi.title, bi.state, bi.author, bi.workstream, CAST(bi.triage AS BOOLEAN) AS triage
          FROM blockers b
          JOIN issues i ON i.id = b.issue
          JOIN workstreams w ON w.id = i.workstream
          JOIN issues bi ON bi.id = b.blocker AND bi.number IS NOT NULL
          WHERE w.repository = ${row.repository} AND w.number = ${row.number}
          ORDER BY b.issue, bi.repository, bi.number`,
      });

      const findPendingBlockerIssues = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ issue: Schema.Int }),
        execute: () => sql`
          SELECT DISTINCT CAST(issue AS INTEGER) AS issue FROM outgoing_changes
          WHERE field = 'blockers' AND status = 'pending' AND issue IS NOT NULL`,
      });

      const findPendingParents = SqlSchema.findAll({
        Request: Schema.Void,
        Result: RepositoryNumber,
        execute: () => sql`
          SELECT DISTINCT i.repository, CAST(i.number AS INTEGER) AS number
          FROM outgoing_changes c
          JOIN issues i ON i.id = c.issue
          WHERE c.field IN ('create', 'parent') AND c.status = 'pending' AND i.number IS NOT NULL
          UNION
          SELECT DISTINCT repository, CAST(number AS INTEGER) AS number
          FROM outgoing_changes
          WHERE field = 'parent' AND status = 'pending' AND issue IS NULL AND number IS NOT NULL`,
      });

      const findTreeData = SqlSchema.findOne({
        Request: RepositoryNumber,
        Result: Schema.Struct({ id: Schema.Int, buckets: Schema.String, nested: Schema.String }),
        execute: (row) => sql`
          SELECT id,
                 CAST(coalesce(json_extract(metadata, '$.github.buckets'), '[]') AS TEXT) AS buckets,
                 CAST(coalesce(json_extract(metadata, '$.github.nested'), '[]') AS TEXT) AS nested
          FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setIssueBucket = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, bucket: Schema.Int }),
        execute: (row) => sql`
          UPDATE issues
          SET metadata = CASE
            WHEN ${row.bucket} = 0 THEN json_remove(metadata, '$.github.bucket')
            ELSE json_set(metadata, '$.github.bucket', ${row.bucket})
          END
          WHERE id = ${row.id}`,
      });

      const addBlockerIssue = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          title: Schema.String,
          body: Schema.String,
          state: Schema.String,
          author: Schema.String,
          kind: Schema.String,
          github: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, kind, triage, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author}, ${row.kind},
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:triage'),
                  json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            title = CASE WHEN issues.triage THEN issues.title ELSE excluded.title END,
            state = excluded.state,
            author = excluded.author`,
      });

      const setTreeData = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, buckets: Schema.String, nested: Schema.String }),
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_set(metadata, '$.github', json(json_set(coalesce(json_extract(metadata, '$.github'), json_object()),
            '$.buckets', json((
              SELECT json_group_array(json(entry)) FROM (
                SELECT n.value AS entry FROM json_each(${row.buckets}) n
                UNION ALL
                SELECT p.value FROM json_each(workstreams.metadata, '$.github.buckets') p
                WHERE json_extract(p.value, '$.pending') = 1
                  AND NOT EXISTS (SELECT 1 FROM json_each(${row.buckets}) n
                                  WHERE json_extract(n.value, '$.number') = json_extract(p.value, '$.number')))
            )),
            '$.nested', json(${row.nested}))))
          WHERE id = ${row.id}`,
      });

      const findBucketWorkstream = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: RepositoryNumber,
        execute: (row) => sql`
          SELECT w.repository, CAST(w.number AS INTEGER) AS number
          FROM workstreams w
          WHERE w.repository = ${row.repository} AND w.state = 'open' AND w.number IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM json_each(coalesce(json_extract(w.metadata, '$.github.buckets'), '[]')) b
              WHERE json_extract(b.value, '$.number') = ${row.number})`,
      });

      const findTreeNode = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Schema.Struct({ workstream: Schema.NullOr(Schema.Int) }),
        execute: (row) =>
          sql`SELECT workstream FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const findInTree = SqlSchema.findOneOption({
        Request: RepositoryNumber,
        Result: Id,
        execute: (row) => sql`
          SELECT i.id FROM issues i JOIN workstreams w ON w.id = i.workstream
          WHERE i.repository = ${row.repository} AND i.number = ${row.number}`,
      });

      const hasIncomingChange = SqlSchema.findAll({
        Request: Schema.String,
        Result: Id,
        execute: (externalId) =>
          sql`SELECT 1 AS id FROM incoming_changes WHERE integration = 'github' AND external_id = ${externalId}`,
      });

      const addIncomingChange = SqlSchema.void({
        Request: Schema.Struct({
          externalId: Schema.String,
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          change: Schema.String,
          actor: Schema.String,
          metadata: Schema.String,
          status: Schema.String,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
          VALUES ('github', ${row.externalId}, ${row.repository}, ${row.number}, ${row.field}, ${row.change}, ${row.actor},
                  ${row.metadata}, ${row.status}, ${row.createdAt})
          ON CONFLICT (integration, external_id) DO NOTHING`,
      });

      const OwnWrite = Schema.Struct({
        repository: Schema.String,
        number: Schema.Int,
        field: Schema.String,
        change: Schema.String,
        otherRepository: Schema.String,
        otherNumber: Schema.Int,
      });
      const deleteOldestOwnWrite = SqlSchema.findAll({
        Request: OwnWrite,
        Result: Id,
        execute: (row) => sql`
          DELETE FROM own_writes
          WHERE id = (
            SELECT o.id FROM own_writes o
            WHERE o.repository = ${row.repository} AND o.number = ${row.number}
              AND o.field = ${row.field}
              AND json_extract(o.metadata, '$.change') = ${row.change}
              AND (
                (o.field = 'parent'
                 AND lower(json_extract(o.metadata, '$.parent_repository')) = lower(${row.otherRepository})
                 AND json_extract(o.metadata, '$.parent') = ${row.otherNumber})
                OR (o.field = 'blockers'
                    AND lower(json_extract(o.metadata, '$.blocker_repository')) = lower(${row.otherRepository})
                    AND json_extract(o.metadata, '$.blocker') = ${row.otherNumber})
              )
            ORDER BY o.id LIMIT 1
          ) RETURNING id`,
      });

      const findTreeOwnWrites = SqlSchema.findAll({
        Request: Schema.Void,
        Result: RepositoryNumber,
        execute: () => sql`
          SELECT DISTINCT repository, number FROM own_writes
          WHERE field IN ('parent', 'blockers')
          ORDER BY repository, number`,
      });

      const namedRepository = Effect.fn("TreeCheck.namedRepository")(function* (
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

      const issueRepository = (issue: SubIssue, from: Repository) =>
        namedRepository(repositoryOfURL(issue.repository_url), from);

      const subIssuesOf = Effect.fn("TreeCheck.subIssuesOf")(function* (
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

      const allBlockers = Effect.fn("TreeCheck.allBlockers")(function* (
        repository: Repository,
        number: number,
      ) {
        return yield* decodeIssues(yield* issueBlockedBy(repository, number));
      });

      const flatSubIssues: (
        from: Repository,
        parent: number,
        bucket: number,
        direct: boolean,
        leaves: Leaves,
      ) => Effect.Effect<ReadonlyArray<SubIssueAt>, GitHubError | DatabaseError> = Effect.fn(
        "TreeCheck.flatSubIssues",
      )(function* (from, parent, bucket, direct, leaves) {
        const issues = yield* subIssuesOf(from, parent);
        const found: Array<SubIssueAt> = [];
        for (const issue of issues) {
          if (hasLabel(issue, workstreamLabel)) {
            if (direct) {
              leaves.nested.push({ number: issue.number, state: issue.state });
            }
            continue;
          }
          const source = yield* issueRepository(issue, from);
          if (Option.isNone(source) || !hasLabel(issue, bucketLabel)) {
            found.push({ issue, from, bucket });
            continue;
          }
          leaves.buckets.push({ number: issue.number, state: issue.state, title: issue.title });
          found.push(
            ...(yield* flatSubIssues(source.value, issue.number, issue.number, false, leaves)),
          );
        }
        return found;
      });

      const findAddedParentEvent = Effect.fn("TreeCheck.findAddedParentEvent")(function* (
        from: Repository,
        parent: number,
        parentExact: string,
        key: string,
        sub: SubIssueAt,
        subRepoName: string,
        subNumber: number,
        childRepo: Option.Option<Repository>,
        bucketRefs: ReadonlySet<string>,
        workstreamRepo: Repository,
        workstream: number,
        eventsOf: EventsOf,
      ) {
        if (Option.isSome(childRepo)) {
          const events = yield* eventsOf(childRepo.value, subNumber);
          for (const event of newest(events)) {
            if (event.event !== "parent_issue_added" || !event.parent_issue) {
              continue;
            }
            const pRepo = treeEventRepository(event.parent_issue, childRepo.value.fullName);
            const pRef = ref(pRepo, event.parent_issue.number);
            if (pRef === key || bucketRefs.has(pRef)) {
              return Option.some<ParentFound>(
                bucketRefs.has(pRef)
                  ? { event, repository: workstreamRepo.fullName, number: workstream }
                  : { event, repository: parentExact, number: event.parent_issue.number },
              );
            }
          }
        }
        const listParent = sub.bucket !== 0 ? sub.bucket : parent;
        const events = yield* eventsOf(from, listParent);
        const childRef = ref(subRepoName, subNumber);
        const added = newestEvent(
          events,
          (event) =>
            event.event === "sub_issue_added" &&
            event.sub_issue != null &&
            ref(treeEventRepository(event.sub_issue, from.fullName), event.sub_issue.number) ===
              childRef,
        );
        return Option.map(added, (event) =>
          sub.bucket !== 0
            ? { event, repository: workstreamRepo.fullName, number: workstream }
            : { event, repository: parentExact, number: parent },
        );
      });

      const findMissingChildEvent = Effect.fn("TreeCheck.findMissingChildEvent")(function* (
        from: Repository,
        parent: number,
        parentExact: string,
        key: string,
        childRef: { readonly repository: string; readonly number: number },
        childRepo: Option.Option<Repository>,
        bucketRefs: ReadonlySet<string>,
        buckets: ReadonlyArray<FoundBucket>,
        workstreamRepo: Repository,
        workstream: number,
        eventsOf: EventsOf,
      ) {
        if (Option.isSome(childRepo)) {
          const events = yield* eventsOf(childRepo.value, childRef.number);
          for (const event of newest(events)) {
            if (!event.parent_issue) {
              continue;
            }
            const pRepo = treeEventRepository(event.parent_issue, childRepo.value.fullName);
            const pNumber = event.parent_issue.number;
            const pRef = ref(pRepo, pNumber);
            if (event.event === "parent_issue_added") {
              if (pRef === key || bucketRefs.has(pRef)) {
                return Option.none<MissingFound>();
              }
              const bucketWorkstream = yield* database(
                findBucketWorkstream({ repository: pRepo, number: pNumber }),
              );
              return Option.some<MissingFound>({
                event,
                change: addedChange,
                repository: Option.isSome(bucketWorkstream)
                  ? bucketWorkstream.value.repository
                  : pRepo,
                number: Option.isSome(bucketWorkstream) ? bucketWorkstream.value.number : pNumber,
              });
            }
            if (event.event === "parent_issue_removed") {
              if (bucketRefs.has(pRef)) {
                return Option.some<MissingFound>({
                  event,
                  change: removedChange,
                  repository: workstreamRepo.fullName,
                  number: workstream,
                });
              }
              return Option.some<MissingFound>({
                event,
                change: removedChange,
                repository: pRef === key ? parentExact : pRepo,
                number: pNumber,
              });
            }
          }
          return Option.none<MissingFound>();
        }
        const removedFrom = (
          events: ReadonlyArray<TreeEvent>,
          listRepo: Repository,
          found: { readonly repository: string; readonly number: number },
        ) =>
          newestEvent(
            events,
            (event) =>
              event.event === "sub_issue_removed" &&
              event.sub_issue != null &&
              ref(
                treeEventRepository(event.sub_issue, listRepo.fullName),
                event.sub_issue.number,
              ) === ref(childRef.repository, childRef.number),
          ).pipe(Option.map((event): MissingFound => ({ event, change: removedChange, ...found })));
        const parentEvents = yield* eventsOf(from, parent);
        const inParent = removedFrom(parentEvents, from, {
          repository: parentExact,
          number: parent,
        });
        if (Option.isSome(inParent)) {
          return inParent;
        }
        for (const bucket of buckets) {
          const bucketEvents = yield* eventsOf(workstreamRepo, bucket.number);
          const inBucket = removedFrom(bucketEvents, workstreamRepo, {
            repository: workstreamRepo.fullName,
            number: workstream,
          });
          if (Option.isSome(inBucket)) {
            return inBucket;
          }
        }
        return Option.none<MissingFound>();
      });

      // isTreeAppActor tells if actor is the bot of the App of the repository, of the target repository, or of the
      // parent repository.
      const isTreeAppActor = Effect.fn("TreeCheck.isTreeAppActor")(function* (
        repository: Repository,
        actor: string,
        targetRepo: string,
        parentRepo: string,
      ) {
        if (sameName(actor, appLogin(repository.appSlug))) {
          return true;
        }
        for (const name of [targetRepo, parentRepo]) {
          if (name === "") {
            continue;
          }
          const found = yield* namedRepository(name, repository);
          if (Option.isSome(found) && sameName(actor, appLogin(found.value.appSlug))) {
            return true;
          }
        }
        return false;
      });

      const recordIncomingChange = Effect.fn("TreeCheck.recordIncomingChange")(function* (
        repository: Repository,
        targetRepo: string,
        number: number,
        field: string,
        change: string,
        event: TreeEvent,
        other: { readonly repository: string; readonly number: number },
      ) {
        const externalId = String(event.id);
        if ((yield* database(hasIncomingChange(externalId))).length > 0) {
          return;
        }
        const actor = event.actor?.login ?? "";
        let status = "pending";
        if (
          yield* isTreeAppActor(
            repository,
            actor,
            targetRepo,
            field === parentField ? other.repository : "",
          )
        ) {
          const own = yield* database(
            deleteOldestOwnWrite({
              repository: targetRepo,
              number,
              field,
              change,
              otherRepository: other.repository,
              otherNumber: other.number,
            }),
          );
          let addMissingChild = false;
          if (own.length === 0 && field === parentField && change === addedChange) {
            const node = yield* database(findTreeNode({ repository: targetRepo, number }));
            addMissingChild = Option.isNone(node) || node.value.workstream === null;
          }
          if (!addMissingChild) {
            status = "done";
          }
        }
        yield* database(
          addIncomingChange({
            externalId,
            repository: targetRepo,
            number,
            field,
            change,
            actor,
            metadata: JSON.stringify(
              field === parentField
                ? { parent_repository: other.repository, parent: other.number }
                : { blocker_repository: other.repository, blocker: other.number },
            ),
            status,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          }),
        );
      });

      const checkWorkstreamTree = Effect.fn("TreeCheck.checkWorkstreamTree")(function* (
        repository: Repository,
        workstream: number,
        forceWalk: ReadonlySet<string>,
        eventsOf: EventsOf,
        markTouched: (repository: string) => void,
      ) {
        const treeKey = { repository: repository.fullName, number: workstream };
        const rows = yield* database(findTree(treeKey));
        const blockerRows = yield* database(findBlockers(treeKey));
        const pendingBlockers = new Set(
          (yield* database(findPendingBlockerIssues(undefined))).map((row) => row.issue),
        );
        const pendingParents = new Set(
          (yield* database(findPendingParents(undefined))).map((row) =>
            ref(row.repository, row.number),
          ),
        );
        const treeData = yield* database(findTreeData(treeKey));
        const root = ref(repository.fullName, workstream);
        const refs = new Map<number, string>();
        const idByRef = new Map<string, number>();
        const repoByRef = new Map<
          string,
          { readonly repository: string; readonly number: number }
        >();
        const bucketByRef = new Map<string, number>();
        for (const row of rows) {
          if (row.number === 0) {
            continue;
          }
          const key = ref(row.issueRepository, row.number);
          refs.set(row.id, key);
          idByRef.set(key, row.id);
          repoByRef.set(key, { repository: row.issueRepository, number: row.number });
          bucketByRef.set(
            key,
            Option.match(Schema.decodeUnknownOption(IssueMetadata)(row.metadata), {
              onNone: () => 0,
              onSome: (meta) => meta.github.bucket ?? 0,
            }),
          );
        }
        const children = new Map<string, Array<string>>();
        for (const row of rows) {
          const key = refs.get(row.id);
          if (key === undefined || pendingParents.has(key)) {
            continue;
          }
          const parent = row.parent === null ? root : refs.get(row.parent);
          if (parent === undefined) {
            continue;
          }
          children.set(parent, [...(children.get(parent) ?? []), key]);
        }
        const dbBlockers = new Map<string, Map<string, BlockerInfo>>();
        for (const row of blockerRows) {
          const node = refs.get(row.issue);
          if (node === undefined) {
            continue;
          }
          const byRef = dbBlockers.get(node) ?? new Map<string, BlockerInfo>();
          dbBlockers.set(node, byRef);
          byRef.set(ref(row.blockerRepository, row.number), {
            repository: row.blockerRepository,
            number: row.number,
            title: row.title,
            state: row.state,
            author: row.author,
            workstreamValid: row.workstream !== null,
            triage: row.triage,
          });
        }
        const leaves: Leaves = { buckets: [], nested: [] };
        let syncChanged = false;
        const visited = new Set<string>();
        const readsBlockers = (issue: SubIssue, key: string) =>
          issue.state === "open" &&
          !pendingBlockers.has(idByRef.get(key) ?? 0) &&
          (issue.issue_dependencies_summary?.total_blocked_by ?? 0) > 0;

        const walk: (
          from: Repository,
          parent: number,
          parentExact: string,
          key: string,
          noSubIssues: boolean,
        ) => Effect.Effect<void, GitHubError | DatabaseError> = Effect.fn("TreeCheck.walk")(
          function* (from, parent, parentExact, key, noSubIssues) {
            visited.add(key);
            const issues = noSubIssues
              ? []
              : yield* flatSubIssues(from, parent, 0, key === root, leaves);
            const bucketRefs = new Set<string>();
            if (key === root) {
              for (const bucket of leaves.buckets) {
                bucketRefs.add(ref(repository.fullName, bucket.number));
              }
            }
            const wantSet = new Set(children.get(key) ?? []);
            const foundSet = new Set<string>();
            const targets: Array<{
              readonly key: string;
              readonly repository: Repository;
              readonly number: number;
            }> = [];
            for (const sub of issues) {
              const subKey = ref(
                issueRepositoryName(sub.issue, sub.from.fullName),
                sub.issue.number,
              );
              const childRepo = yield* issueRepository(sub.issue, sub.from);
              if (
                Option.isSome(childRepo) &&
                wantSet.has(subKey) &&
                !pendingParents.has(subKey) &&
                readsBlockers(sub.issue, subKey)
              ) {
                targets.push({
                  key: subKey,
                  repository: childRepo.value,
                  number: sub.issue.number,
                });
              }
            }
            const reads = yield* Effect.forEach(
              targets,
              (target) => Effect.result(allBlockers(target.repository, target.number)),
              { concurrency: readsAtOnce },
            );
            const blockersOf = new Map(targets.map((target, i) => [target.key, reads[i]]));

            for (const sub of issues) {
              const issue = sub.issue;
              const subRepoName = issueRepositoryName(issue, sub.from.fullName);
              const subNumber = issue.number;
              const subKey = ref(subRepoName, subNumber);
              foundSet.add(subKey);
              if (pendingParents.has(subKey)) {
                continue;
              }
              const childRepo = yield* issueRepository(issue, sub.from);
              if (!wantSet.has(subKey)) {
                const added = yield* findAddedParentEvent(
                  from,
                  parent,
                  parentExact,
                  key,
                  sub,
                  subRepoName,
                  subNumber,
                  childRepo,
                  bucketRefs,
                  repository,
                  workstream,
                  eventsOf,
                );
                if (Option.isSome(added)) {
                  yield* recordIncomingChange(
                    repository,
                    subRepoName,
                    subNumber,
                    parentField,
                    addedChange,
                    added.value.event,
                    added.value,
                  );
                  markTouched(subRepoName);
                }
                continue;
              }
              const id = idByRef.get(subKey) ?? 0;
              if (sub.bucket !== (bucketByRef.get(subKey) ?? 0)) {
                yield* database(setIssueBucket({ id, bucket: sub.bucket }));
                bucketByRef.set(subKey, sub.bucket);
              }
              if ((issue.state !== "open" && !forceWalk.has(subKey)) || Option.isNone(childRepo)) {
                continue;
              }
              const child = childRepo.value;
              if (issue.state === "open" && !pendingBlockers.has(id)) {
                const ghMap = new Map<string, SubIssue>();
                if (readsBlockers(issue, subKey)) {
                  const read = blockersOf.get(subKey);
                  if (read !== undefined && Result.isFailure(read)) {
                    return yield* Effect.fail(read.failure);
                  }
                  for (const blocker of read?.success ?? []) {
                    ghMap.set(
                      ref(issueRepositoryName(blocker, child.fullName), blocker.number),
                      blocker,
                    );
                  }
                }
                const dbMap = dbBlockers.get(subKey) ?? new Map<string, BlockerInfo>();
                for (const [blockerKey, info] of dbMap) {
                  const found = ghMap.get(blockerKey);
                  if (found !== undefined) {
                    if (
                      !info.workstreamValid &&
                      (info.state !== found.state ||
                        (info.title !== found.title && !info.triage) ||
                        info.author !== (found.user?.login ?? ""))
                    ) {
                      yield* database(
                        addBlockerIssue({
                          repository: info.repository,
                          number: info.number,
                          ...issueFields(found),
                        }),
                      );
                      syncChanged = true;
                    }
                    continue;
                  }
                  const event = newestBlockerEvent(
                    yield* eventsOf(child, subNumber),
                    "blocked_by_removed",
                    child.fullName,
                    blockerKey,
                  );
                  if (Option.isSome(event)) {
                    yield* recordIncomingChange(
                      repository,
                      child.fullName,
                      subNumber,
                      blockersField,
                      removedChange,
                      event.value,
                      { repository: info.repository, number: info.number },
                    );
                    markTouched(child.fullName);
                  }
                }
                for (const [blockerKey, found] of ghMap) {
                  if (dbMap.has(blockerKey)) {
                    continue;
                  }
                  const event = newestBlockerEvent(
                    yield* eventsOf(child, subNumber),
                    "blocked_by_added",
                    child.fullName,
                    blockerKey,
                  );
                  if (Option.isSome(event)) {
                    yield* recordIncomingChange(
                      repository,
                      child.fullName,
                      subNumber,
                      blockersField,
                      addedChange,
                      event.value,
                      {
                        repository: issueRepositoryName(found, child.fullName),
                        number: found.number,
                      },
                    );
                    markTouched(child.fullName);
                  }
                }
              }
              if (!visited.has(subKey)) {
                yield* walk(child, subNumber, child.fullName, subKey, hasNoSubIssues(issue));
              }
            }
            for (const want of children.get(key) ?? []) {
              const wanted = repoByRef.get(want);
              if (foundSet.has(want) || pendingParents.has(want) || wanted === undefined) {
                continue;
              }
              const childRepo = yield* namedRepository(wanted.repository, repository);
              const missing = yield* findMissingChildEvent(
                from,
                parent,
                parentExact,
                key,
                wanted,
                childRepo,
                bucketRefs,
                leaves.buckets,
                repository,
                workstream,
                eventsOf,
              );
              if (Option.isSome(missing)) {
                yield* recordIncomingChange(
                  repository,
                  wanted.repository,
                  wanted.number,
                  parentField,
                  missing.value.change,
                  missing.value.event,
                  missing.value,
                );
                markTouched(wanted.repository);
              }
            }
          },
        );

        yield* walk(repository, workstream, repository.fullName, root, false);

        const storedBuckets = (yield* decodeStored(Buckets, treeData.buckets)).filter(
          // setTreeData keeps a pending bucket that GitHub does not show as a sub-issue of the Workstream yet.
          (bucket) =>
            !(bucket.pending === true) ||
            leaves.buckets.some((found) => found.number === bucket.number),
        );
        const storedNested = yield* decodeStored(Nested, treeData.nested);
        const foundBuckets = leaves.buckets.toSorted(byNumber);
        const foundNested = leaves.nested.toSorted(byNumber);
        const sortedStoredBuckets = storedBuckets.toSorted(byNumber);
        const sortedStoredNested = storedNested.toSorted(byNumber);
        const sameBuckets =
          foundBuckets.length === sortedStoredBuckets.length &&
          foundBuckets.every(
            (bucket, i) =>
              bucket.number === (sortedStoredBuckets[i]?.number ?? 0) &&
              bucket.state === sortedStoredBuckets[i]?.state &&
              sortedStoredBuckets[i]?.pending !== true,
          );
        const sameNested =
          foundNested.length === sortedStoredNested.length &&
          foundNested.every(
            (nested, i) =>
              nested.number === sortedStoredNested[i]?.number &&
              nested.state === sortedStoredNested[i]?.state,
          );
        if (!sameBuckets || !sameNested) {
          yield* database(
            setTreeData({
              id: treeData.id,
              buckets: JSON.stringify(foundBuckets),
              nested: JSON.stringify(foundNested),
            }),
          );
          syncChanged = true;
        }
        if (syncChanged) {
          yield* goSocket.publishWorkstreams;
        }
      });

      const consumeOwnWrites = Effect.fn("TreeCheck.consumeOwnWrites")(function* (
        repository: Repository,
        eventsOf: EventsOf,
        loadEvents: (repo: Repository, numbers: ReadonlyArray<number>) => Effect.Effect<void>,
      ) {
        const rows = (yield* database(findTreeOwnWrites(undefined))).filter((row) =>
          sameName(row.repository, repository.fullName),
        );
        yield* loadEvents(
          repository,
          rows.map((row) => row.number),
        );
        const app = appLogin(repository.appSlug);
        for (const row of rows) {
          for (const event of yield* eventsOf(repository, row.number)) {
            if (!sameName(event.actor?.login ?? "", app)) {
              continue;
            }
            const externalId = String(event.id);
            if ((yield* database(hasIncomingChange(externalId))).length > 0) {
              continue;
            }
            const parentOf = event.parent_issue;
            const blockedBy = event.blocked_by;
            const kinds: Record<string, { field: string; change: string } | undefined> = {
              parent_issue_added: { field: parentField, change: addedChange },
              parent_issue_removed: { field: parentField, change: removedChange },
              blocked_by_added: { field: blockersField, change: addedChange },
              blocked_by_removed: { field: blockersField, change: removedChange },
            };
            const kind = kinds[event.event];
            const other = kind?.field === parentField ? parentOf : blockedBy;
            if (kind === undefined || !other) {
              continue;
            }
            const otherRepository = treeEventRepository(other, repository.fullName);
            const own = yield* database(
              deleteOldestOwnWrite({
                repository: row.repository,
                number: row.number,
                field: kind.field,
                change: kind.change,
                otherRepository,
                otherNumber: other.number,
              }),
            );
            if (own.length === 0) {
              continue;
            }
            yield* database(
              addIncomingChange({
                externalId,
                repository: row.repository,
                number: row.number,
                field: kind.field,
                change: kind.change,
                actor: event.actor?.login ?? "",
                metadata: JSON.stringify(
                  kind.field === parentField
                    ? { parent_repository: otherRepository, parent: other.number }
                    : { blocker_repository: otherRepository, blocker: other.number },
                ),
                status: "done",
                createdAt: DateTime.formatIso(yield* DateTime.now),
              }),
            );
          }
        }
      });

      const check = Effect.fn("TreeCheck.check")(function* (
        repositoryName: string,
        forceWalk: ReadonlyArray<typeof RepositoryNumber.Type>,
      ) {
        const touched: Array<string> = [];
        const markTouched = (name: string) => {
          if (!touched.includes(name)) {
            touched.push(name);
          }
        };
        return yield* Effect.gen(function* () {
          if (!(yield* copyState.isCopied(repositoryName))) {
            return touched;
          }
          const repository = yield* github.repository(repositoryName);
          const { eventsOf, loadEvents } = eventsReader();
          const forced = new Set(forceWalk.map((item) => ref(item.repository, item.number)));
          for (const workstream of yield* database(findWorkstreams(repositoryName))) {
            yield* checkWorkstreamTree(
              repository,
              workstream.number,
              forced,
              eventsOf,
              markTouched,
            );
          }
          yield* consumeOwnWrites(repository, eventsOf, loadEvents);
          return touched;
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("The check of the copied trees failed.").pipe(
              Effect.annotateLogs({ repository: repositoryName, error: String(error) }),
              Effect.as(touched),
            ),
          ),
        );
      });

      const addedSubIssues = Effect.fn("TreeCheck.addedSubIssues")(function* (
        repositoryName: string,
        workstream: number,
        fromName: string,
        parent: number,
      ) {
        const home = yield* github.repository(repositoryName);
        const from = yield* github.repository(fromName);
        const { eventsOf } = eventsReader();
        const leaves: Leaves = { buckets: [], nested: [] };
        const found = yield* flatSubIssues(from, parent, 0, false, leaves);
        const bucketRefs = new Set(
          leaves.buckets.map((bucket) => ref(from.fullName, bucket.number)),
        );
        const added: Array<typeof AddedSubIssue.Type> = [];
        for (const sub of found) {
          if (sub.issue.state !== "open") {
            continue;
          }
          const source = yield* issueRepository(sub.issue, sub.from);
          if (Option.isNone(source)) {
            continue;
          }
          const inTree = yield* database(
            findInTree({ repository: source.value.fullName, number: sub.issue.number }),
          );
          if (Option.isSome(inTree)) {
            continue;
          }
          const event = yield* findAddedParentEvent(
            from,
            parent,
            from.fullName,
            ref(from.fullName, parent),
            sub,
            source.value.fullName,
            sub.issue.number,
            source,
            bucketRefs,
            home,
            workstream,
            eventsOf,
          );
          if (Option.isNone(event)) {
            continue;
          }
          const actor = event.value.event.actor?.login ?? "";
          added.push({
            repository: source.value.fullName,
            number: sub.issue.number,
            actor,
            createdAt: event.value.event.created_at,
            byApp: yield* isTreeAppActor(
              home,
              actor,
              source.value.fullName,
              event.value.repository,
            ),
          });
        }
        return added;
      });

      const addedByApp = Effect.fn("TreeCheck.addedByApp")(function* (
        repository: Repository,
        workstream: number,
        copied: typeof AddedByAppIssue.Type,
        childRepo: Option.Option<Repository>,
        wsApp: string,
        childApp: string,
        eventsOf: EventsOf,
      ) {
        const parentRepoName =
          copied.parentNumber === 0 ? repository.fullName : copied.parentRepository;
        const parentNumber = copied.parentNumber === 0 ? workstream : copied.parentNumber;
        const parentKey = ref(parentRepoName, parentNumber);
        const bucketKey = ref(repository.fullName, copied.bucket);
        const byApp = (actor: string, other: string) =>
          sameName(actor, wsApp) || sameName(actor, other);
        if (Option.isSome(childRepo)) {
          for (const event of newest(yield* eventsOf(childRepo.value, copied.number))) {
            if (event.event !== "parent_issue_added" || !event.parent_issue) {
              continue;
            }
            const pRef = ref(
              treeEventRepository(event.parent_issue, childRepo.value.fullName),
              event.parent_issue.number,
            );
            if (pRef === parentKey || (copied.bucket !== 0 && pRef === bucketKey)) {
              return byApp(event.actor?.login ?? "", childApp);
            }
          }
        }
        const named = yield* namedRepository(parentRepoName, repository);
        if (Option.isNone(named)) {
          return false;
        }
        const listRepo = copied.bucket !== 0 ? repository : named.value;
        const listParent = copied.bucket !== 0 ? copied.bucket : parentNumber;
        const childRef = ref(copied.repository, copied.number);
        const added = newestEvent(
          yield* eventsOf(listRepo, listParent),
          (event) =>
            event.event === "sub_issue_added" &&
            event.sub_issue != null &&
            ref(treeEventRepository(event.sub_issue, listRepo.fullName), event.sub_issue.number) ===
              childRef,
        );
        return (
          Option.isSome(added) && byApp(added.value.actor?.login ?? "", appLogin(listRepo.appSlug))
        );
      });

      const appAddedIssues = Effect.fn("TreeCheck.appAddedIssues")(function* (
        repositoryName: string,
        workstream: number,
        issues: ReadonlyArray<typeof AddedByAppIssue.Type>,
      ) {
        const repository = yield* github.repository(repositoryName);
        const wsApp = appLogin(repository.appSlug);
        const { eventsOf } = eventsReader();
        const added: Array<typeof RepositoryNumber.Type> = [];
        for (const copied of issues) {
          const existing = yield* database(
            findTreeNode({ repository: copied.repository, number: copied.number }),
          );
          if (Option.isSome(existing) && existing.value.workstream !== null) {
            continue;
          }
          const childRepo = yield* namedRepository(copied.repository, repository);
          const childApp =
            Option.isSome(childRepo) && childRepo.value.appSlug !== ""
              ? appLogin(childRepo.value.appSlug)
              : wsApp;
          if (!sameName(copied.author, wsApp) && !sameName(copied.author, childApp)) {
            continue;
          }
          if (
            yield* addedByApp(repository, workstream, copied, childRepo, wsApp, childApp, eventsOf)
          ) {
            added.push({ repository: copied.repository, number: copied.number });
          }
        }
        return added;
      });

      return TreeCheck.of({ check, addedSubIssues, appAddedIssues });
    }),
  );
}
