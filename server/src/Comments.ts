import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { CommentCursor, IssueComment, ReviewComment } from "./api/Comments.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  commentsSince,
  formatRfc3339Seconds,
  GitHub,
  GitHubError,
  reviewCommentsSince,
  type Repository,
  type UnknownRepository,
} from "./GitHub.ts";

const issueCommentsEndpoint = "issue_comments";
const reviewCommentsEndpoint = "review_comments";

const CursorKey = Schema.Struct({ repository: Schema.String, endpoint: Schema.String });
const CursorRow = Schema.Struct({
  since: Schema.NullOr(Schema.String),
  etag: Schema.NullOr(Schema.String),
});
const HandledKey = Schema.Struct({
  repository: Schema.String,
  issue: Schema.Int,
  comment: Schema.Int,
});
const HandledRow = Schema.Struct({ handled: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

// numberOfUrl gives the number at the end of the issue_url or pull_request_url of a comment.
export const numberOfUrl = (url: string) => {
  const trimmed = url.endsWith("/") ? url.slice(0, -1) : url;
  const tail = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (!/^\d+$/.test(tail)) {
    return 0;
  }
  const parsed = Number(tail);
  return Number.isSafeInteger(parsed) ? parsed : 0;
};

const parseInt64 = (text: string) => {
  if (!/^-?\d+$/.test(text)) {
    return Option.none<number>();
  }
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? Option.some(parsed) : Option.none<number>();
};

type CommentsError = DatabaseError | GitHubError | UnknownRepository;

export interface CommentResult<C> {
  readonly comments: Readonly<Record<string, ReadonlyArray<C>>>;
  readonly cursor: typeof CommentCursor.Type;
}

export class Comments extends Context.Service<
  Comments,
  {
    // issueComments reads the new conversation comments of repository after its cursor (or issuesSince), drops handled
    // answer comments, and gives them grouped by issue or pull request number with the next cursor.
    readonly issueComments: (
      repository: string,
      issuesSince: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<CommentResult<typeof IssueComment.Type>, CommentsError>;
    // reviewComments reads the new review comments of repository after its cursor (or issuesSince), and gives them
    // grouped by pull request number with the next cursor.
    readonly reviewComments: (
      repository: string,
      issuesSince: Option.Option<DateTime.Utc>,
    ) => Effect.Effect<CommentResult<typeof ReviewComment.Type>, CommentsError>;
  }
>()("mobius/server/Comments") {
  static readonly layer = Layer.effect(
    Comments,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;

      const getCursor = SqlSchema.findAll({
        Request: CursorKey,
        Result: CursorRow,
        execute: (row) =>
          sql`SELECT since, etag FROM sync_cursors WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });

      const isHandledAnswer = SqlSchema.findAll({
        Request: HandledKey,
        Result: HandledRow,
        execute: (row) => sql`
          SELECT EXISTS (
            SELECT 1 FROM inbox_items
            WHERE repository = ${row.repository}
              AND issue = ${row.issue}
              AND json_extract(metadata, '$.github.handledAnswer') = ${row.comment}
          ) AS handled`,
      });

      const readNewComments = Effect.fn("Comments.readNewComments")(function* <Raw, Out>(
        repositoryName: string,
        endpoint: string,
        issuesSince: Option.Option<DateTime.Utc>,
        list: (
          repo: Repository,
          since: Option.Option<DateTime.Utc>,
        ) => Effect.Effect<ReadonlyArray<Raw>, GitHubError>,
        parse: (raw: Raw) => {
          readonly id: number;
          readonly createdAt: string;
          readonly number: number;
          readonly value: Out;
        },
      ) {
        const repo = yield* github.repository(repositoryName);
        const cursor = (yield* database(getCursor({ repository: repositoryName, endpoint })))[0];
        const cursorSince =
          cursor !== undefined && cursor.since !== null
            ? Option.some(
                yield* database(Schema.decodeEffect(Schema.DateTimeUtcFromString)(cursor.since)),
              )
            : Option.none<DateTime.Utc>();
        let lastID = 0;
        if (cursor !== undefined && cursor.etag !== null) {
          const parsedID = parseInt64(cursor.etag);
          if (Option.isNone(parsedID)) {
            return yield* new DatabaseError({
              cause: new Error(`invalid comment cursor etag: ${cursor.etag}`),
            });
          }
          lastID = parsedID.value;
        }
        const since = Option.orElse(cursorSince, () => issuesSince);
        const listed = yield* list(repo, since);

        const parsed: Array<{
          readonly id: number;
          readonly createdAt: DateTime.Utc;
          readonly number: number;
          readonly value: Out;
        }> = [];
        for (const item of listed) {
          const entry = parse(item);
          const createdAt = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(
            entry.createdAt,
          ).pipe(Effect.mapError((cause) => new GitHubError({ cause })));
          if (
            entry.id <= lastID ||
            (Option.isNone(cursorSince) &&
              Option.isSome(issuesSince) &&
              !DateTime.isGreaterThan(createdAt, issuesSince.value))
          ) {
            continue;
          }
          parsed.push({
            id: entry.id,
            createdAt,
            number: entry.number,
            value: entry.value,
          });
        }

        const sorted = parsed.toSorted((a, b) => a.id - b.id);
        let nextSince: string | null = cursor?.since ?? null;
        let nextEtag: string | null = cursor?.etag ?? null;
        const byNumber: Record<string, Array<Out>> = {};
        let previousID: number | undefined;
        for (const comment of sorted) {
          if (comment.id === previousID) {
            continue;
          }
          previousID = comment.id;
          const key = String(comment.number);
          const bucket = byNumber[key];
          if (bucket === undefined) {
            byNumber[key] = [comment.value];
          } else {
            bucket.push(comment.value);
          }
          nextSince = formatRfc3339Seconds(comment.createdAt);
          nextEtag = String(comment.id);
        }

        return {
          comments: byNumber,
          cursor: { since: nextSince, etag: nextEtag },
        };
      });

      const issueComments = Effect.fn("Comments.issueComments")(function* (
        repositoryName: string,
        issuesSince: Option.Option<DateTime.Utc>,
      ) {
        const result = yield* readNewComments(
          repositoryName,
          issueCommentsEndpoint,
          issuesSince,
          commentsSince,
          (comment) => {
            const id = Number(comment.id);
            return {
              id,
              createdAt: comment.created_at,
              number: numberOfUrl(comment.issue_url),
              value: {
                id,
                issue_url: comment.issue_url,
                html_url: comment.html_url,
                user: comment.user === null ? null : { login: comment.user.login },
                body: comment.body ?? "",
                created_at: comment.created_at,
                updated_at: comment.updated_at,
                ...(comment.performed_via_github_app != null &&
                comment.performed_via_github_app.slug !== undefined
                  ? { performed_via_github_app: { slug: comment.performed_via_github_app.slug } }
                  : {}),
              },
            };
          },
        );
        const filtered: Record<string, ReadonlyArray<typeof IssueComment.Type>> = {};
        for (const [key, list] of Object.entries(result.comments)) {
          const issue = Number(key);
          const kept: Array<typeof IssueComment.Type> = [];
          for (const comment of list) {
            const rows = yield* database(
              isHandledAnswer({
                repository: repositoryName,
                issue,
                comment: comment.id,
              }),
            );
            if ((rows[0]?.handled ?? 0) === 0) {
              kept.push(comment);
            }
          }
          if (kept.length > 0) {
            filtered[key] = kept;
          }
        }
        return { comments: filtered, cursor: result.cursor };
      });

      const reviewComments = Effect.fn("Comments.reviewComments")(function* (
        repositoryName: string,
        issuesSince: Option.Option<DateTime.Utc>,
      ) {
        return yield* readNewComments(
          repositoryName,
          reviewCommentsEndpoint,
          issuesSince,
          reviewCommentsSince,
          (comment) => {
            const id = Number(comment.id);
            return {
              id,
              createdAt: comment.created_at,
              number: numberOfUrl(comment.pull_request_url),
              value: {
                id,
                pull_request_url: comment.pull_request_url,
                ...(comment.html_url !== undefined ? { html_url: comment.html_url } : {}),
                user: comment.user === null ? null : { login: comment.user.login },
                body: comment.body,
                created_at: comment.created_at,
                updated_at: comment.updated_at,
                path: comment.path,
                ...(comment.line !== undefined ? { line: comment.line } : {}),
                ...(comment.in_reply_to_id !== undefined
                  ? { in_reply_to_id: comment.in_reply_to_id }
                  : {}),
                original_commit_id: comment.original_commit_id,
              },
            };
          },
        );
      });

      return Comments.of({ issueComments, reviewComments });
    }),
  );
}
