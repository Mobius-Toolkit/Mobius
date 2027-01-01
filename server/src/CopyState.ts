import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GoSocket } from "./GoSocket.ts";

const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    github: Schema.Struct({ labels: Schema.optional(Schema.Array(Schema.String)) }),
  }),
);

const MetadataRow = Schema.Struct({ metadata: Schema.String });
const Found = Schema.Struct({ found: Schema.Int });
const Name = Schema.Struct({ repository: Schema.String });

const copyRepairEndpoint = "copy_repair";
const issuesEndpoint = "issues";
const readyUpgradeEndpoint = "ready_upgrade";

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class CopyState extends Context.Service<
  CopyState,
  {
    // changeCopiedLabels adds and removes labels on the copied row of the issue, counts the change in label_changes in
    // the same transaction, and publishes the change Workstreams. A missing row still counts the change.
    readonly changeCopiedLabels: (
      repository: string,
      number: number,
      add: ReadonlyArray<string>,
      remove: ReadonlyArray<string>,
    ) => Effect.Effect<void, DatabaseError>;
    // isCopied tells if the copy of the repository is complete.
    readonly isCopied: (repository: string) => Effect.Effect<boolean, DatabaseError>;
    // breakCopy tells that the copy of the repository needs a repair after a failed update. The next poll copies the
    // trees again, also after a restart.
    readonly breakCopy: (repository: string) => Effect.Effect<void, DatabaseError>;
    // forgetCopies removes the copy and the cursors of each copied repository that is not in repositories.
    readonly forgetCopies: (
      repositories: ReadonlyArray<string>,
    ) => Effect.Effect<void, DatabaseError>;
    // updateCopiedIssue changes the author and labels of the copied row of the issue. It gives false when the copy has
    // the same values. It keeps the labels of the copy when a local change changed them after the count labelChanges of
    // the repository, because the labels of the issue can be old.
    readonly updateCopiedIssue: (
      repository: string,
      number: number,
      author: string,
      labels: ReadonlyArray<string>,
      labelChanges: number,
    ) => Effect.Effect<boolean, DatabaseError>;
    // copiedWorkstreamOf gives the Workstream of the issue number of repositoryUrl, the API URL of a repository, in the
    // copy of repository. A copied Workstream is its own Workstream.
    readonly copiedWorkstreamOf: (
      repository: string,
      number: number,
      repositoryUrl: string,
    ) => Effect.Effect<{ readonly workstream: number; readonly known: boolean }, DatabaseError>;
  }
>()("mobius/server/CopyState") {
  static readonly layer = Layer.effect(
    CopyState,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;

      const findMetadata = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: MetadataRow,
        execute: (row) =>
          sql`SELECT metadata FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setIssueLabels = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          labels: Schema.Array(Schema.String),
        }),
        execute: (row) => sql`
          UPDATE issues SET metadata = json_set(metadata, '$.github.labels', json(${JSON.stringify(row.labels)}))
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      // label_changes.count is the count of the repository after the change, so the largest count of a repository is
      // the count of all its changes. The key repository is lower case, because GitHub does not tell the case of a name.
      const countChange = SqlSchema.void({
        Request: Schema.Struct({ ...RepositoryNumber.fields, at: Schema.String }),
        execute: (row) => sql`
          INSERT INTO label_changes (repository, number, count, changed_at)
          VALUES (${row.repository.toLowerCase()}, ${row.number},
                  (SELECT COALESCE(MAX(count), 0) + 1 FROM label_changes WHERE repository = ${row.repository.toLowerCase()}),
                  ${row.at})
          ON CONFLICT (repository, number) DO UPDATE SET count = excluded.count, changed_at = excluded.changed_at`,
      });

      const changeCopiedLabels = Effect.fn("CopyState.changeCopiedLabels")(function* (
        repository: string,
        number: number,
        add: ReadonlyArray<string>,
        remove: ReadonlyArray<string>,
      ) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* findMetadata({ repository, number });
              const row = rows[0];
              if (row !== undefined) {
                const stored = yield* Schema.decodeUnknownEffect(Metadata)(row.metadata);
                const labels = (stored.github.labels ?? []).filter(
                  (name) => !remove.includes(name),
                );
                for (const name of add) {
                  if (!labels.includes(name)) {
                    labels.push(name);
                  }
                }
                yield* setIssueLabels({ repository, number, labels: labels.toSorted() });
              }
              yield* countChange({ repository, number, at });
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
      });

      const findCopied = SqlSchema.findAll({
        Request: Name,
        Result: Found,
        execute: (row) =>
          sql`SELECT 1 AS found FROM copied_repositories WHERE repository = ${row.repository}`,
      });

      const isCopied = Effect.fn("CopyState.isCopied")(function* (repository: string) {
        return (yield* database(findCopied({ repository }))).length > 0;
      });

      const breakCopy = Effect.fn("CopyState.breakCopy")(function* (repository: string) {
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`DELETE FROM copied_repositories WHERE repository = ${repository}`;
              yield* sql`INSERT INTO sync_cursors (repository, endpoint) VALUES (${repository}, ${copyRepairEndpoint})
                ON CONFLICT (repository, endpoint) DO UPDATE SET since = excluded.since, etag = excluded.etag`;
            }),
          ),
        );
      });

      const listCopiedRepositories = SqlSchema.findAll({
        Request: Schema.Struct({}),
        Result: Name,
        execute: () => sql`SELECT DISTINCT repository FROM workstreams`,
      });

      // The blockers of an issue with a pending blockers change stay, because the change reads them.
      const forgetCopy = (repository: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM blockers WHERE issue IN (
                SELECT i.id FROM issues i JOIN workstreams w ON w.id = i.workstream WHERE w.repository = ${repository}
              ) AND NOT EXISTS (
                SELECT 1 FROM outgoing_changes c
                WHERE c.issue = blockers.issue AND c.field = 'blockers' AND c.status = 'pending'
              )`;
            yield* sql`UPDATE issues SET workstream = NULL, parent = NULL
              WHERE workstream IN (SELECT w.id FROM workstreams w WHERE w.repository = ${repository})`;
            yield* sql`UPDATE outgoing_changes SET status = 'refused'
              WHERE status = 'pending' AND issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
            yield* sql`DELETE FROM blockers WHERE issue IN (SELECT id FROM issues WHERE workstream IS NULL)`;
            yield* sql`DELETE FROM issues WHERE workstream IS NULL AND triage = 0 AND start_requested_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM blockers WHERE blockers.blocker = issues.id)`;
            yield* sql`DELETE FROM workstreams WHERE repository = ${repository}`;
            yield* sql`DELETE FROM sync_cursors WHERE repository = ${repository}
              AND endpoint IN (${issuesEndpoint}, ${readyUpgradeEndpoint}, ${copyRepairEndpoint})`;
            yield* sql`DELETE FROM copied_repositories WHERE repository = ${repository}`;
          }),
        );

      const forgetCopies = Effect.fn("CopyState.forgetCopies")(function* (
        repositories: ReadonlyArray<string>,
      ) {
        const stored = yield* database(listCopiedRepositories({}));
        for (const { repository } of stored) {
          if (repositories.includes(repository)) {
            continue;
          }
          yield* database(forgetCopy(repository));
          yield* goSocket.publishWorkstreams;
        }
      });

      const setAuthor = SqlSchema.findAll({
        Request: Schema.Struct({ ...RepositoryNumber.fields, author: Schema.String }),
        Result: Found,
        execute: (row) => sql`
          UPDATE issues SET author = ${row.author}
          WHERE repository = ${row.repository} AND number = ${row.number} AND author != ${row.author}
          RETURNING 1 AS found`,
      });

      const findLabelChange = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Schema.Struct({ count: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(COALESCE(MAX(count), 0) AS INTEGER) AS count FROM label_changes
          WHERE repository = ${row.repository.toLowerCase()} AND number = ${row.number}`,
      });

      const updateCopiedIssue = Effect.fn("CopyState.updateCopiedIssue")(function* (
        repository: string,
        number: number,
        author: string,
        labels: ReadonlyArray<string>,
        labelChanges: number,
      ) {
        const sorted = labels.toSorted();
        return yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const row = (yield* findMetadata({ repository, number }))[0];
              if (row === undefined) {
                return false;
              }
              const authorChanged = (yield* setAuthor({ repository, number, author })).length > 0;
              const changedAt = (yield* findLabelChange({ repository, number }))[0]?.count ?? 0;
              if (changedAt > labelChanges) {
                return authorChanged;
              }
              const stored = yield* Schema.decodeUnknownEffect(Metadata)(row.metadata);
              const storedLabels = stored.github.labels ?? [];
              if (
                storedLabels.length === sorted.length &&
                storedLabels.every((name, i) => name === sorted[i])
              ) {
                return authorChanged;
              }
              yield* setIssueLabels({ repository, number, labels: sorted });
              return true;
            }),
          ),
        );
      });

      const findOpenWorkstream = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Found,
        execute: (row) => sql`
          SELECT 1 AS found FROM workstreams
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const findIssueWorkstream = SqlSchema.findAll({
        Request: Schema.Struct({
          workstreamRepository: Schema.String,
          ...RepositoryNumber.fields,
        }),
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(w.number AS INTEGER) AS number FROM issues i
          JOIN workstreams w ON w.id = i.workstream
          WHERE w.repository = ${row.workstreamRepository} AND i.repository = ${row.repository}
            AND i.number = ${row.number}
          LIMIT 1`,
      });

      const copiedWorkstreamOf = Effect.fn("CopyState.copiedWorkstreamOf")(function* (
        repository: string,
        number: number,
        repositoryUrl: string,
      ) {
        const own = repositoryUrl.toLowerCase().endsWith(`/repos/${repository.toLowerCase()}`);
        if (own && (yield* database(findOpenWorkstream({ repository, number }))).length > 0) {
          return { workstream: number, known: true };
        }
        const marker = repositoryUrl.indexOf("/repos/");
        const issueRepository = marker < 0 ? "" : repositoryUrl.slice(marker + "/repos/".length);
        const found = yield* database(
          findIssueWorkstream({
            workstreamRepository: repository,
            repository: issueRepository,
            number,
          }),
        );
        const workstream = found[0]?.number;
        return workstream === undefined
          ? { workstream: 0, known: false }
          : { workstream, known: true };
      });

      return CopyState.of({
        changeCopiedLabels,
        isCopied,
        breakCopy,
        forgetCopies,
        updateCopiedIssue,
        copiedWorkstreamOf,
      });
    }),
  );
}
