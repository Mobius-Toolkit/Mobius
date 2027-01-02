import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  GitHub,
  issue,
  issueBodyEdits,
  issueEvents,
  issueFields,
  openIssuesWithLabel,
} from "./GitHub.ts";
import type { GitHubError, Repository, UnknownRepository } from "./GitHub.ts";

import { OutgoingChanges } from "./OutgoingChanges.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { Triagers } from "./Triagers.ts";

const triageLabel = "mobius:triage";
const triageField = "triage";
const triageRowsEndpoint = "triage_rows";

const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });
const Found = Schema.Struct({ found: Schema.Int });
const Triage = Schema.Struct({ triage: Schema.Int });
const Id = Schema.Struct({ id: Schema.Int });

const IssueRow = Schema.Struct({
  ...RepositoryNumber.fields,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  kind: Schema.String,
  github: Schema.String,
  triage: Schema.Boolean,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

type IssueTriageError = DatabaseError | GitHubError | UnknownRepository | GoSocketError;

export class IssueTriage extends Context.Service<
  IssueTriage,
  {
    // setTriage sets the triage state of the issue number in issues and adds the outgoing change that writes the label
    // mobius:triage. An issue with no row gets a row with no Workstream, so the row is no tree issue. A row in no tree
    // gets the text of the issue when the state changes to true, so the Triager reads the text of that time. After the
    // commit, the change to true starts the Triager of an open issue in no Workstream, and the change to false stops
    // it. It sends the change at once, and it tells if the state changed. at is the time of the text of the issue, when
    // it is given (the time of the label event of an incoming change), so an edit of the author after the label does
    // not change the text.
    readonly setTriage: (
      repository: string,
      number: number,
      triage: boolean,
      at: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<boolean, IssueTriageError>;
    // addTriageRows adds a row with the triage state and no Workstream for each open issue of the repository that has
    // the label mobius:triage and no row in issues, with the text of the issue. It adds no outgoing change, because the
    // label is already on GitHub. It runs one time for each repository: a row in sync_cursors keeps that.
    readonly addTriageRows: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
    // hasTriageState tells if the issue has the label mobius:triage or a row in issues.
    readonly hasTriageState: (
      repository: string,
      number: number,
      labeled: boolean,
    ) => Effect.Effect<boolean, DatabaseError>;
  }
>()("mobius/server/IssueTriage") {
  static readonly layer = Layer.effect(
    IssueTriage,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const outgoing = yield* OutgoingChanges;
      const triagers = yield* Triagers;

      const findTriage = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Triage,
        execute: (row) =>
          sql`SELECT CAST(triage AS INTEGER) AS triage FROM issues
              WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setIssueTriage = SqlSchema.void({
        Request: Schema.Struct({ ...RepositoryNumber.fields, triage: Schema.Boolean }),
        execute: (row) =>
          sql`UPDATE issues SET triage = ${row.triage ? 1 : 0}
              WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      // A row in a tree keeps its text. A row in no tree gets the text of the issue.
      const addTriageIssue = SqlSchema.void({
        Request: IssueRow,
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, kind, triage, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author}, ${row.kind},
                  ${row.triage ? 1 : 0}, json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            triage = excluded.triage,
            title = CASE WHEN issues.workstream IS NULL THEN excluded.title ELSE issues.title END,
            body = CASE WHEN issues.workstream IS NULL THEN excluded.body ELSE issues.body END,
            state = CASE WHEN issues.workstream IS NULL THEN excluded.state ELSE issues.state END,
            author = CASE WHEN issues.workstream IS NULL THEN excluded.author ELSE issues.author END`,
      });

      const addTriageChange = SqlSchema.findAll({
        Request: Schema.Struct({ ...RepositoryNumber.fields, at: Schema.String }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, field, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${triageField}, 'pending', ${row.at})
          RETURNING id`,
      });

      const hasCursor = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        Result: Found,
        execute: (row) => sql`
          SELECT 1 AS found FROM sync_cursors WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });

      const setCursor = SqlSchema.void({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        execute: (row) => sql`
          INSERT INTO sync_cursors (repository, endpoint) VALUES (${row.repository}, ${row.endpoint})
          ON CONFLICT (repository, endpoint) DO UPDATE SET since = NULL, etag = NULL`,
      });

      // The body is the newest edit at or before at, and the title is the old name of the first rename after at. The
      // current text stays where no edit or rename shows the change.
      const textAt = Effect.fn("IssueTriage.textAt")(function* (
        read: Repository,
        number: number,
        title: string,
        body: string,
        at: DateTime.Utc,
      ) {
        const events = yield* issueEvents(read, number);
        const edits = yield* issueBodyEdits(read, number);
        const edit = edits.find((candidate) =>
          DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(candidate.editedAt), at),
        );
        const renamed = events.find(
          (event) =>
            event.event === "renamed" &&
            DateTime.isGreaterThan(DateTime.makeUnsafe(event.created_at), at),
        );
        return {
          title: renamed !== undefined && "rename" in renamed ? renamed.rename.from : title,
          body: edit?.diff ?? body,
        };
      });

      const setTriage = Effect.fn("IssueTriage.setTriage")(function* (
        repository: string,
        number: number,
        triage: boolean,
        at: Option.Option<DateTime.Utc>,
      ) {
        const stored = (yield* database(findTriage({ repository, number })))[0];
        const before = stored !== undefined && stored.triage !== 0;
        let row: typeof IssueRow.Type | undefined;
        let triaging:
          { readonly state: string; readonly labels: ReadonlyArray<string> } | undefined;
        if (stored === undefined || (triage && !before)) {
          const read = yield* github.repository(repository);
          const found = yield* issue(read, number);
          if (Option.isNone(found)) {
            return false;
          }
          const fields = issueFields(found.value);
          const text = Option.isSome(at)
            ? yield* textAt(read, number, fields.title, fields.body, at.value)
            : fields;
          row = { repository, number, ...fields, ...text, triage };
          triaging = { state: fields.state, labels: fields.labels };
        }
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const written = row;
        const id = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              if (written === undefined) {
                yield* setIssueTriage({ repository, number, triage });
              } else {
                yield* addTriageIssue(written);
              }
              return (yield* addTriageChange({ repository, number, at: createdAt }))[0]?.id;
            }),
          ),
        );
        const changed = triage !== before;
        if (changed && !triage) {
          yield* triagers.stop(repository, number);
        }
        if (changed && triage && triaging !== undefined) {
          if (yield* triagers.triaging({ repository, number, ...triaging })) {
            yield* triagers.restart(repository, number);
          }
        }
        if (id !== undefined) {
          yield* outgoing.sendNow(repository, id);
        }
        return changed;
      });

      const addTriageRows = Effect.fn("IssueTriage.addTriageRows")(function* (repository: string) {
        if ((yield* database(hasCursor({ repository, endpoint: triageRowsEndpoint }))).length > 0) {
          return;
        }
        const issues = yield* openIssuesWithLabel(
          yield* github.repository(repository),
          triageLabel,
        );
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              for (const found of issues) {
                const number = found.number;
                if ((yield* findTriage({ repository, number })).length === 0) {
                  yield* addTriageIssue({
                    repository,
                    number,
                    ...issueFields(found),
                    triage: true,
                  });
                }
              }
              yield* setCursor({ repository, endpoint: triageRowsEndpoint });
            }),
          ),
        );
      });

      const hasTriageState = Effect.fn("IssueTriage.hasTriageState")(function* (
        repository: string,
        number: number,
        labeled: boolean,
      ) {
        return labeled || (yield* database(findTriage({ repository, number }))).length > 0;
      });

      return IssueTriage.of({ setTriage, addTriageRows, hasTriageState });
    }),
  );
}
