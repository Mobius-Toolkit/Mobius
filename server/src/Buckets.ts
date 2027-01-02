import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { CopyState } from "./CopyState.ts";
import {
  attempt,
  closeIssue,
  GitHub,
  type GitHubError,
  issue as readIssue,
  parentIssue,
  refusedByGitHub,
  type Repository,
  subIssues,
  type UnknownRepository,
} from "./GitHub.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { addedChange, bucketCapacity, bucketField, findOrCreateIssue } from "./IssueCreate.ts";

const bucketLabel = "mobius:bucket";
const labeledChange = "labeled";
const closedChange = "closed";
const maxDirectSubIssues = 50;
const directSubIssuesTarget = 30;
const maxBucketMoves = 100;

const bucketBody = (workstream: number) =>
  `This bucket holds sub-issues of the Workstream #${workstream}.\n\n` +
  "GitHub allows at most 100 sub-issues for one issue. Mobius moves sub-issues of a Workstream below buckets, " +
  "so the Workstream can get new sub-issues and each issue stays in the tree of its Workstream. " +
  "A closed bucket holds closed issues, and an open bucket holds open issues.";

interface TreeIssue {
  readonly id: number | bigint;
  readonly number: number;
  readonly state: string;
  readonly labels: ReadonlyArray<string | { readonly name?: string }>;
  readonly closed_at?: string | null;
  readonly created_at: string;
  readonly repository_url?: string;
}

interface Bucket {
  readonly number: number;
  closed: boolean;
  count: number;
  counted: boolean;
}

interface PendingBucket {
  readonly number: number;
  readonly marker: string;
  readonly title: string;
  readonly closed: boolean;
}

interface Fill {
  readonly repository: Repository;
  readonly workstream: number;
  // moves counts the calls that add a sub-issue in one poll of the repository, for all Workstreams.
  readonly moves: { count: number };
  // buckets are the direct sub-issues with the bucket label, the highest number first.
  buckets: Array<Bucket>;
  // direct is the number of direct sub-issues of the Workstream.
  direct: number;
  // placed holds the ids of the issues that makeRoom already moved below a new bucket.
  readonly placed: Set<number>;
  // changed tells that a write changed the tree of the Workstream.
  changed: boolean;
}

type Addable = Pick<TreeIssue, "id" | "number" | "repository_url">;

const hasLabel = (issue: TreeIssue, name: string) =>
  issue.labels.some((label) => (typeof label === "string" ? label : label.name) === name);

const byClosedAt = (a: TreeIssue, b: TreeIssue) =>
  (a.closed_at ?? "").localeCompare(b.closed_at ?? "");

const byCreatedAt = (a: TreeIssue, b: TreeIssue) => a.created_at.localeCompare(b.created_at);

const repositoryOf = (issue: Addable, repository: string) => {
  const url = issue.repository_url ?? "";
  if (url.toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`)) {
    return repository;
  }
  const marker = url.indexOf("/repos/");
  return marker < 0 ? "" : url.slice(marker + "/repos/".length);
};

const Id = Schema.Struct({ id: Schema.Int });
const NumberRow = Schema.Struct({ number: Schema.Int });

const PendingRow = Schema.Struct({
  workstream: Schema.Int,
  number: Schema.Int,
  marker: Schema.String,
  title: Schema.String,
  closed: Schema.BooleanFromBit,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class Buckets extends Context.Service<
  Buckets,
  {
    // fill moves the sub-issues of each Workstream of the repository that has too many direct sub-issues into
    // buckets. It decides from the issues table and from workstreams.metadata, and reads GitHub only for a Workstream
    // that needs work. The sub-issues of a bucket count as no direct sub-issue of the Workstream. A failed write ends
    // the work for its Workstream, and the next poll tries again.
    readonly fill: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository | GoSocketError>;
  }
>()("mobius/server/Buckets") {
  static readonly layer = Layer.effect(
    Buckets,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const copy = yield* CopyState;
      const events = yield* IncomingEvents;
      const go = yield* GoSocket;

      const listNeeding = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, maximum: Schema.Int }),
        Result: NumberRow,
        execute: (row) => sql`
          SELECT CAST(w.number AS INTEGER) AS number FROM workstreams w
          WHERE w.repository = ${row.repository} AND w.state = 'open' AND w.number IS NOT NULL
            AND ((SELECT COUNT(*) FROM issues c
                  WHERE c.workstream = w.id AND c.parent IS NULL AND json_extract(c.metadata, '$.github.bucket') IS NULL)
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.buckets'))
                 + (SELECT COUNT(*) FROM json_each(w.metadata, '$.github.nested')) > ${row.maximum}
                 OR EXISTS (
                     SELECT 1 FROM json_each(w.metadata, '$.github.buckets') b
                     WHERE json_extract(b.value, '$.state') = 'open'
                       AND (NOT EXISTS (SELECT 1 FROM issues c
                                        WHERE c.workstream = w.id AND json_extract(c.metadata, '$.github.bucket') = json_extract(b.value, '$.number'))
                            OR EXISTS (SELECT 1 FROM issues c
                                       WHERE c.workstream = w.id AND json_extract(c.metadata, '$.github.bucket') = json_extract(b.value, '$.number')
                                         AND c.state = 'closed'))))
          ORDER BY w.number`,
      });

      const listPending = SqlSchema.findAll({
        Request: Schema.String,
        Result: PendingRow,
        execute: (repository) => sql`
          SELECT CAST(w.number AS INTEGER) AS workstream,
                 CAST(coalesce(json_extract(b.value, '$.number'), 0) AS INTEGER) AS number,
                 CAST(coalesce(json_extract(b.value, '$.marker'), '') AS TEXT) AS marker,
                 CAST(coalesce(json_extract(b.value, '$.title'), '') AS TEXT) AS title,
                 CAST(json_extract(b.value, '$.state') = 'closed' AS INTEGER) AS closed
          FROM workstreams w, json_each(w.metadata, '$.github.buckets') b
          WHERE w.repository = ${repository} AND w.state = 'open' AND w.number IS NOT NULL
            AND json_extract(b.value, '$.pending') = 1
          ORDER BY w.number, b.key`,
      });

      const addPending = SqlSchema.void({
        Request: Schema.Struct({
          bucket: Schema.String,
          repository: Schema.String,
          workstream: Schema.Int,
        }),
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_set(metadata, '$.github', json(json_set(coalesce(json_extract(metadata, '$.github'), json_object()),
              '$.buckets', json(json_insert(coalesce(json_extract(metadata, '$.github.buckets'), json('[]')), '$[#]', json(CAST(${row.bucket} AS TEXT)))))))
          WHERE repository = ${row.repository} AND number = ${row.workstream}`,
      });

      const setNumber = SqlSchema.void({
        Request: Schema.Struct({
          marker: Schema.String,
          number: Schema.Int,
          repository: Schema.String,
          workstream: Schema.Int,
        }),
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_set(metadata, '$.github.buckets[' || (
              SELECT b.key FROM json_each(workstreams.metadata, '$.github.buckets') b
              WHERE json_extract(b.value, '$.marker') = ${row.marker}) || '].number', ${row.number})
          WHERE repository = ${row.repository} AND number = ${row.workstream}
            AND EXISTS (SELECT 1 FROM json_each(workstreams.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.marker') = ${row.marker})`,
      });

      const BucketState = Schema.Struct({
        number: Schema.Int,
        state: Schema.String,
        repository: Schema.String,
        workstream: Schema.Int,
      });

      const setState = SqlSchema.void({
        Request: BucketState,
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_set(metadata, '$.github.buckets[' || (
              SELECT b.key FROM json_each(workstreams.metadata, '$.github.buckets') b
              WHERE json_extract(b.value, '$.number') = ${row.number}) || '].state', ${row.state})
          WHERE repository = ${row.repository} AND number = ${row.workstream}
            AND EXISTS (SELECT 1 FROM json_each(workstreams.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.number') = ${row.number})`,
      });

      const complete = SqlSchema.void({
        Request: BucketState,
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_set(json_remove(metadata, '$.github.buckets[' || (
              SELECT b.key FROM json_each(workstreams.metadata, '$.github.buckets') b
              WHERE json_extract(b.value, '$.number') = ${row.number}) || '].pending'),
              '$.github.buckets[' || (
              SELECT b.key FROM json_each(workstreams.metadata, '$.github.buckets') b
              WHERE json_extract(b.value, '$.number') = ${row.number}) || '].state', ${row.state})
          WHERE repository = ${row.repository} AND number = ${row.workstream}
            AND EXISTS (SELECT 1 FROM json_each(workstreams.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.number') = ${row.number})`,
      });

      const deleteBucket = SqlSchema.void({
        Request: Schema.Struct({
          number: Schema.Int,
          repository: Schema.String,
          workstream: Schema.Int,
        }),
        execute: (row) => sql`
          UPDATE workstreams
          SET metadata = json_remove(metadata, '$.github.buckets[' || (
              SELECT b.key FROM json_each(workstreams.metadata, '$.github.buckets') b
              WHERE json_extract(b.value, '$.number') = ${row.number}) || ']')
          WHERE repository = ${row.repository} AND number = ${row.workstream}
            AND EXISTS (SELECT 1 FROM json_each(workstreams.metadata, '$.github.buckets') b WHERE json_extract(b.value, '$.number') = ${row.number})`,
      });

      const findRow = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setBucket = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, bucket: Schema.Int }),
        execute: (row) => sql`
          UPDATE issues SET metadata = json_set(metadata, '$.github.bucket', ${row.bucket}) WHERE id = ${row.id}`,
      });

      const deleteOwnWrite = SqlSchema.void({
        Request: Id,
        execute: (row) => sql`DELETE FROM own_writes WHERE id = ${row.id}`,
      });

      // own stores that the call of the bucket machinery makes the change kind on the issue number of repository, so
      // the poll makes no incoming change for the event of the call.
      const own = (repository: string, number: number, kind: string) =>
        events.addOwnWrite(repository, number, bucketField, "", kind);

      // addCall counts each call toward the limit of moves, also a refused one, because it uses the rate limit of
      // GitHub.
      const addCall = Effect.fn("Buckets.addCall")(function* (
        f: Fill,
        parent: number,
        issue: Addable,
      ) {
        f.moves.count++;
        yield* attempt(() =>
          f.repository.octokit.request(
            "POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues",
            {
              owner: f.repository.owner,
              repo: f.repository.name,
              issue_number: parent,
              sub_issue_id: Number(issue.id),
              replace_parent: true,
            },
          ),
        );
      });

      // ownAdd stores the own write of a call that GitHub accepted. Only the poll of the repository reads the events,
      // and it is the caller of the add, so no poll reads the event before the own write exists.
      const ownAdd = (f: Fill, issue: Addable) =>
        own(repositoryOf(issue, f.repository.fullName), issue.number, addedChange);

      const add = Effect.fn("Buckets.add")(function* (f: Fill, parent: number, issue: Addable) {
        yield* addCall(f, parent, issue);
        yield* ownAdd(f, issue);
      });

      // storeBucketOf stores in the row of issue that it is below the bucket. The issue can be in another repository
      // than the Workstream. An issue with no row has nothing to store.
      const storeBucketOf = Effect.fn("Buckets.storeBucketOf")(function* (
        f: Fill,
        issue: Addable,
        bucket: number,
      ) {
        const [row] = yield* database(
          findRow({
            repository: repositoryOf(issue, f.repository.fullName),
            number: issue.number,
          }),
        );
        if (row !== undefined) {
          yield* database(setBucket({ id: row.id, bucket }));
        }
      });

      const addOrRefused = Effect.fn("Buckets.addOrRefused")(function* (
        f: Fill,
        parent: number,
        issue: Addable,
      ) {
        const result = yield* addCall(f, parent, issue).pipe(Effect.result);
        if (result._tag === "Success") {
          yield* ownAdd(f, issue);
          return true;
        }
        if (!refusedByGitHub(result.failure)) {
          return yield* Effect.fail(result.failure);
        }
        yield* Effect.logWarning("GitHub refused the move below a bucket.").pipe(
          Effect.annotateLogs({
            repository: f.repository.fullName,
            issue: issue.number,
            parent,
            error: String(result.failure),
          }),
        );
        return false;
      });

      // closeBucket closes the bucket issue number and stores the state in its entry.
      const closeBucket = Effect.fn("Buckets.closeBucket")(function* (f: Fill, number: number) {
        const written = yield* own(f.repository.fullName, number, closedChange);
        const closed = yield* closeIssue(f.repository, number, "completed").pipe(Effect.result);
        if (closed._tag === "Failure") {
          yield* database(deleteOwnWrite({ id: written }));
          return yield* Effect.fail(closed.failure);
        }
        yield* database(
          setState({
            number,
            state: "closed",
            repository: f.repository.fullName,
            workstream: f.workstream,
          }),
        );
      });

      // makeRoom moves the first direct sub-issue of the Workstream with the state of the bucket below the bucket,
      // when the Workstream has no room for the bucket. GitHub refuses the add of the bucket below a Workstream with
      // 100 sub-issues.
      const makeRoom = Effect.fn("Buckets.makeRoom")(function* (
        f: Fill,
        bucket: number,
        closed: boolean,
      ) {
        const direct = yield* subIssues(f.repository, f.workstream);
        if (direct.length < bucketCapacity || f.moves.count >= maxBucketMoves) {
          return;
        }
        const candidates = direct
          .filter((issue) => !hasLabel(issue, bucketLabel) && (issue.state === "closed") === closed)
          .toSorted(closed ? byClosedAt : byCreatedAt);
        for (const issue of candidates) {
          if (f.moves.count >= maxBucketMoves) {
            return;
          }
          if (!(yield* addOrRefused(f, bucket, issue))) {
            continue;
          }
          yield* storeBucketOf(f, issue, bucket);
          f.placed.add(Number(issue.id));
          f.direct--;
          f.changed = true;
          return;
        }
      });

      // completeBucket closes the bucket when it has to be closed, adds it below the Workstream when it is not a
      // sub-issue yet, and ends the pending state of its entry.
      const completeBucket = Effect.fn("Buckets.completeBucket")(function* (
        f: Fill,
        issue: { readonly id: number; readonly number: number; readonly state: string },
        closed: boolean,
      ) {
        let state = issue.state;
        if (closed && state === "open") {
          yield* closeBucket(f, issue.number);
          state = "closed";
        }
        const parent = yield* parentIssue(f.repository, issue.number);
        if (Option.isNone(parent) || parent.value.number !== f.workstream) {
          yield* makeRoom(f, issue.number, closed);
          yield* add(f, f.workstream, issue);
          f.changed = true;
        }
        yield* database(
          complete({
            number: issue.number,
            state,
            repository: f.repository.fullName,
            workstream: f.workstream,
          }),
        );
      });

      // makeIssue gives the bucket issue that has the marker, or makes it, and stores its number in the entry of the
      // bucket.
      const makeIssue = Effect.fn("Buckets.makeIssue")(function* (
        f: Fill,
        marker: string,
        title: string,
      ) {
        const issue = yield* findOrCreateIssue(
          f.repository,
          marker,
          title,
          bucketBody(f.workstream),
          [bucketLabel],
        );
        f.changed = true;
        yield* own(f.repository.fullName, issue.number, labeledChange);
        yield* database(
          setNumber({
            marker,
            number: issue.number,
            repository: f.repository.fullName,
            workstream: f.workstream,
          }),
        );
        return issue;
      });

      // createBucket makes a bucket below the Workstream. It stores the entry of the bucket in workstreams.metadata
      // before the call to GitHub, with the marker of the bucket issue. The entry stays pending until the bucket is
      // closed, when it has to be closed, and below the Workstream. Thus a failed call, also a call that GitHub did
      // but did not answer, makes no second bucket.
      const createBucket = Effect.fn("Buckets.createBucket")(function* (f: Fill, closed: boolean) {
        const title = `Bucket ${f.buckets.length + 1} of #${f.workstream}`;
        const marker = `<!-- mobius:bucket ${yield* Clock.currentTimeNanos} -->`;
        yield* database(
          addPending({
            bucket: JSON.stringify({
              state: closed ? "closed" : "open",
              title,
              pending: true,
              marker,
            }),
            repository: f.repository.fullName,
            workstream: f.workstream,
          }),
        );
        const issue = yield* makeIssue(f, marker, title);
        yield* completeBucket(f, issue, closed);
        const created: Bucket = { number: issue.number, closed, count: 0, counted: false };
        f.buckets.unshift(created);
        f.direct++;
        return created;
      });

      // target gives the bucket of the state with the highest number that has fewer than 100 sub-issues, or a new
      // bucket. It reads the number of sub-issues of a bucket from GitHub, because the summary of an issue can be late.
      const target = Effect.fn("Buckets.target")(function* (f: Fill, closed: boolean) {
        for (const candidate of f.buckets) {
          if (candidate.closed !== closed) {
            continue;
          }
          if (!candidate.counted) {
            candidate.count = (yield* subIssues(f.repository, candidate.number)).length;
            candidate.counted = true;
          }
          if (candidate.count < bucketCapacity) {
            return candidate;
          }
        }
        return yield* createBucket(f, closed);
      });

      // move adds issue below a bucket for closed or open issues, and tells if it moved the issue. GitHub can refuse
      // the add for one issue for good, for example at the depth limit. Then the issue stays. The move stops at the
      // limit of moves of a poll.
      const move = Effect.fn("Buckets.move")(function* (
        f: Fill,
        issue: TreeIssue,
        closed: boolean,
        fromDirect: boolean,
      ) {
        if (f.moves.count >= maxBucketMoves) {
          return false;
        }
        const below = yield* target(f, closed);
        if (f.placed.has(Number(issue.id))) {
          return true;
        }
        if (!(yield* addOrRefused(f, below.number, issue))) {
          return false;
        }
        yield* storeBucketOf(f, issue, below.number);
        below.count++;
        f.changed = true;
        if (fromDirect) {
          f.direct--;
        }
        return true;
      });

      // emptyOpenBuckets moves the closed issues of each open bucket into closed buckets, and closes each open bucket
      // that has no sub-issues. While the Workstream has too many direct sub-issues, an empty open bucket stays open:
      // GitHub refused the moves into it, and a closed bucket would make the next poll create a new open bucket.
      const emptyOpenBuckets = Effect.fn("Buckets.emptyOpenBuckets")(function* (f: Fill) {
        for (const open of f.buckets.slice()) {
          if (open.closed) {
            continue;
          }
          const issues = yield* subIssues(f.repository, open.number);
          let remaining = issues.length;
          for (const issue of issues) {
            if (issue.state !== "closed") {
              continue;
            }
            if (yield* move(f, issue, true, false)) {
              remaining--;
            }
          }
          if (remaining > 0 || f.direct > maxDirectSubIssues) {
            continue;
          }
          yield* closeBucket(f, open.number);
          open.closed = true;
          f.changed = true;
        }
      });

      // finishBucket completes a bucket that an earlier poll did not complete. An entry with no number lacks its
      // issue. An entry whose issue is gone is deleted.
      const finishBucket = Effect.fn("Buckets.finishBucket")(function* (
        f: Fill,
        row: PendingBucket,
      ) {
        const found =
          row.number === 0
            ? Option.some(yield* makeIssue(f, row.marker, row.title))
            : Option.map(yield* readIssue(f.repository, row.number), (read) => ({
                id: Number(read.id),
                number: read.number,
                state: read.state,
              }));
        if (Option.isNone(found)) {
          yield* database(
            deleteBucket({
              number: row.number,
              repository: f.repository.fullName,
              workstream: f.workstream,
            }),
          );
          return;
        }
        yield* completeBucket(f, found.value, row.closed);
      });

      const run = Effect.fn("Buckets.run")(function* (
        f: Fill,
        pending: ReadonlyArray<PendingBucket>,
        needed: boolean,
      ) {
        for (const row of pending) {
          yield* finishBucket(f, row);
        }
        if (!needed) {
          return;
        }
        const direct = yield* subIssues(f.repository, f.workstream);
        f.direct = direct.length;
        const closedIssues: Array<TreeIssue> = [];
        const openIssues: Array<TreeIssue> = [];
        for (const issue of direct) {
          if (hasLabel(issue, bucketLabel)) {
            f.buckets.push({
              number: issue.number,
              closed: issue.state === "closed",
              count: 0,
              counted: false,
            });
          } else if (issue.state === "closed") {
            closedIssues.push(issue);
          } else {
            openIssues.push(issue);
          }
        }
        f.buckets = f.buckets.toSorted((a, b) => b.number - a.number);
        if (f.direct > maxDirectSubIssues) {
          for (const issue of closedIssues.toSorted(byClosedAt)) {
            yield* move(f, issue, true, true);
          }
          for (const issue of openIssues.toSorted(byCreatedAt)) {
            if (f.direct <= directSubIssuesTarget) {
              break;
            }
            yield* move(f, issue, false, true);
          }
        }
        yield* emptyOpenBuckets(f);
      });

      const fill = Effect.fn("Buckets.fill")(function* (name: string) {
        if (!(yield* copy.isCopied(name))) {
          return;
        }
        const repository = yield* github.repository(name);
        const pending = yield* database(listPending(name));
        const needing = yield* database(
          listNeeding({ repository: name, maximum: maxDirectSubIssues }),
        );
        const workstreams = [
          ...new Set([
            ...needing.map((row) => row.number),
            ...pending.map((row) => row.workstream),
          ]),
        ].toSorted((a, b) => a - b);
        const moves = { count: 0 };
        let changed = false;
        for (const workstream of workstreams) {
          const f: Fill = {
            repository,
            workstream,
            moves,
            buckets: [],
            direct: 0,
            placed: new Set(),
            changed: false,
          };
          yield* run(
            f,
            pending.filter((row) => row.workstream === workstream),
            needing.some((row) => row.number === workstream),
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("fill the buckets").pipe(
                Effect.annotateLogs({ repository: name, workstream, error: String(error) }),
              ),
            ),
          );
          changed = changed || f.changed;
        }
        if (changed) {
          yield* go.publishWorkstreams;
        }
      });

      return Buckets.of({ fill });
    }),
  );
}
