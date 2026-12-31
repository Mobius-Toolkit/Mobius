import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Layer, Option } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { Api } from "../src/api/Api.ts";
import { CommentsHandlers } from "../src/api/CommentsHandlers.ts";
import { QueryErrorsLayer } from "../src/api/UsageHandlers.ts";
import { RequestLimitsLayer } from "../src/api/VoiceHandlers.ts";
import { Comments, numberOfUrl } from "../src/Comments.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "owner/shop";

interface FakeIssueComment {
  readonly id: number;
  readonly issueNumber: number;
  readonly login: string | null;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly appSlug?: string | null;
}

interface FakeReviewComment {
  readonly id: number;
  readonly pullRequestNumber: number;
  readonly login: string | null;
  readonly body: string;
  readonly createdAt: string;
  readonly path?: string;
  readonly line?: number | null;
  readonly inReplyToId?: number;
  readonly htmlUrl?: string;
}

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeFakeGitHub = () => {
  const issueComments: Array<FakeIssueComment> = [];
  const reviewComments: Array<FakeReviewComment> = [];
  const seenQueries: Array<{ path: string; since: string | null }> = [];

  const fakeFetch = async (url: string | URL | Request) => {
    const address = new URL(String(url));
    if (address.pathname === "/repos/owner/shop/issues/comments") {
      seenQueries.push({
        path: address.pathname,
        since: address.searchParams.get("since"),
      });
      return jsonResponse(
        issueComments.map((comment) => ({
          id: comment.id,
          issue_url: `https://api.github.test/repos/owner/shop/issues/${comment.issueNumber}`,
          html_url: `https://github.test/owner/shop/issues/${comment.issueNumber}#issuecomment-${comment.id}`,
          user: comment.login === null ? null : { login: comment.login },
          body: comment.body,
          created_at: comment.createdAt,
          updated_at: comment.updatedAt ?? comment.createdAt,
          ...(comment.appSlug === undefined
            ? {}
            : {
                performed_via_github_app:
                  comment.appSlug === null ? null : { slug: comment.appSlug },
              }),
        })),
      );
    }
    if (address.pathname === "/repos/owner/shop/pulls/comments") {
      seenQueries.push({
        path: address.pathname,
        since: address.searchParams.get("since"),
      });
      return jsonResponse(
        reviewComments.map((comment) => ({
          id: comment.id,
          pull_request_url: `https://api.github.test/repos/owner/shop/pulls/${comment.pullRequestNumber}`,
          ...(comment.htmlUrl === undefined ? {} : { html_url: comment.htmlUrl }),
          user: comment.login === null ? null : { login: comment.login },
          body: comment.body,
          created_at: comment.createdAt,
          updated_at: comment.createdAt,
          path: comment.path ?? "file.ts",
          ...(comment.line === undefined ? {} : { line: comment.line }),
          ...(comment.inReplyToId === undefined ? {} : { in_reply_to_id: comment.inReplyToId }),
          original_commit_id: "deadbeef",
        })),
      );
    }
    return jsonResponse({ message: "Not Found" }, 404);
  };

  const repository: Repository = {
    fullName: shop,
    owner: "owner",
    name: "shop",
    defaultBranch: "main",
    cloneUrl: "",
    appId: 1,
    appSlug: "mobius",
    octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fakeFetch } }),
    token: () => Effect.succeed(""),
    readToken: () => Effect.succeed(""),
  };

  const databaseLayer = Layer.unwrap(
    testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
  );
  const serviceLayer = Comments.layer.pipe(
    Layer.provide(
      Layer.mock(GitHub)({
        repository: (fullName) =>
          fullName === shop
            ? Effect.succeed(repository)
            : Effect.fail(new UnknownRepository({ fullName })),
      }),
    ),
    Layer.provideMerge(databaseLayer),
  );

  const apiLayer = Layer.mergeAll(
    CommentsHandlers,
    QueryErrorsLayer,
    RequestLimitsLayer,
    HttpServer.layerServices,
  ).pipe(Layer.provideMerge(serviceLayer), Layer.provide(BunServices.layer));

  return {
    issueComments,
    reviewComments,
    seenQueries,
    apiLayer,
  };
};

const commentsClient = HttpApiTest.groups(Api, ["comments"]);

describe("Comments", () => {
  it("numberOfUrl parses the trailing number of an issue or pull request URL", () => {
    assert.strictEqual(numberOfUrl("https://api.github.com/repos/owner/shop/issues/42"), 42);
    assert.strictEqual(numberOfUrl("https://api.github.com/repos/owner/shop/pulls/17/"), 17);
    assert.strictEqual(
      numberOfUrl("https://api.github.com/repos/owner/shop/issues/not-a-number"),
      0,
    );
    assert.strictEqual(numberOfUrl(""), 0);
  });

  it.effect(
    "issueComments deduplicates, sorts by id, filters by issuesSince, and advances cursor",
    () => {
      const fake = makeFakeGitHub();
      fake.issueComments.push(
        {
          id: 20,
          issueNumber: 5,
          login: "owner",
          body: "older",
          createdAt: "2026-10-04T09:59:59Z",
        },
        {
          id: 35,
          issueNumber: 8,
          login: "alice",
          body: "second",
          createdAt: "2026-10-04T10:00:05Z",
          appSlug: "mobius",
        },
        {
          id: 30,
          issueNumber: 8,
          login: "owner",
          body: "first",
          createdAt: "2026-10-04T10:00:02Z",
        },
        {
          id: 30,
          issueNumber: 8,
          login: "owner",
          body: "first",
          createdAt: "2026-10-04T10:00:02Z",
        },
        {
          id: 40,
          issueNumber: 5,
          login: null,
          body: "same-second",
          createdAt: "2026-10-04T10:00:05Z",
        },
      );
      return Effect.gen(function* () {
        const client = yield* commentsClient;
        const response = yield* client.comments.issueComments({
          payload: {
            repository: shop,
            issuesSince: DateTime.makeUnsafe("2026-10-04T10:00:00.500Z"),
          },
        });

        assert.deepStrictEqual(fake.seenQueries, [
          { path: "/repos/owner/shop/issues/comments", since: "2026-10-04T10:00:00Z" },
        ]);
        assert.deepStrictEqual(
          response.comments["8"]?.map((comment) => comment.id),
          [30, 35],
        );
        assert.strictEqual(response.comments["8"]?.[1]?.performed_via_github_app?.slug, "mobius");
        assert.deepStrictEqual(
          response.comments["5"]?.map((comment) => comment.id),
          [40],
        );
        assert.strictEqual(response.comments["5"]?.[0]?.user, null);
        assert.deepStrictEqual(response.cursor, {
          since: "2026-10-04T10:00:05Z",
          etag: "40",
        });
      }).pipe(Effect.provide(fake.apiLayer));
    },
  );

  it.effect(
    "issueComments uses stored cursor, includes newer ids in same second, and drops handled answers",
    () => {
      const fake = makeFakeGitHub();
      fake.issueComments.push(
        {
          id: 30,
          issueNumber: 8,
          login: "owner",
          body: "already seen",
          createdAt: "2026-10-04T10:00:05Z",
        },
        {
          id: 31,
          issueNumber: 8,
          login: "owner",
          body: "handled answer",
          createdAt: "2026-10-04T10:00:05Z",
        },
        {
          id: 32,
          issueNumber: 9,
          login: "owner",
          body: "unhandled",
          createdAt: "2026-10-04T10:00:06Z",
        },
      );
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const client = yield* commentsClient;
        yield* sql`INSERT INTO sync_cursors (repository, endpoint, since, etag)
        VALUES (${shop}, 'issue_comments', '2026-10-04T10:00:05Z', '30')`;
        yield* sql`INSERT INTO inbox_items (kind, organization, repository, workstream_repository, workstream, issue, title, text, link, time, metadata)
        VALUES ('stopped', 'owner', ${shop}, ${shop}, 1, 8, 't', 'b', '', '2026-10-04T10:00:00Z', '{"github":{"handledAnswer":31}}')`;

        const response = yield* client.comments.issueComments({
          payload: { repository: shop },
        });

        assert.deepStrictEqual(fake.seenQueries, [
          { path: "/repos/owner/shop/issues/comments", since: "2026-10-04T10:00:05Z" },
        ]);
        assert.isUndefined(response.comments["8"]);
        assert.deepStrictEqual(
          response.comments["9"]?.map((comment) => comment.id),
          [32],
        );
        assert.deepStrictEqual(response.cursor, {
          since: "2026-10-04T10:00:06Z",
          etag: "32",
        });
      }).pipe(Effect.provide(fake.apiLayer));
    },
  );

  it.effect(
    "reviewComments omits since when no cursor or issuesSince exists, and groups by pull request",
    () => {
      const fake = makeFakeGitHub();
      fake.reviewComments.push(
        {
          id: 102,
          pullRequestNumber: 12,
          login: "owner",
          body: "reply",
          createdAt: "2026-10-04T11:00:02Z",
          line: 14,
          inReplyToId: 101,
        },
        {
          id: 101,
          pullRequestNumber: 12,
          login: "mobius[bot]",
          body: "finding",
          createdAt: "2026-10-04T11:00:01Z",
          htmlUrl: "https://github.test/owner/shop/pull/12#discussion_r101",
        },
      );
      return Effect.gen(function* () {
        const comments = yield* Comments;
        const client = yield* commentsClient;

        const response = yield* client.comments.reviewComments({
          payload: { repository: shop },
        });

        assert.deepStrictEqual(fake.seenQueries, [
          { path: "/repos/owner/shop/pulls/comments", since: null },
        ]);
        assert.deepStrictEqual(
          response.comments["12"]?.map((comment) => comment.id),
          [101, 102],
        );
        assert.strictEqual(
          response.comments["12"]?.[0]?.html_url,
          "https://github.test/owner/shop/pull/12#discussion_r101",
        );
        assert.strictEqual(response.comments["12"]?.[1]?.in_reply_to_id, 101);
        assert.deepStrictEqual(response.cursor, {
          since: "2026-10-04T11:00:02Z",
          etag: "102",
        });

        const unknown = yield* comments
          .reviewComments("other/repo", Option.none())
          .pipe(Effect.flip);
        assert.strictEqual(unknown._tag, "UnknownRepository");
      }).pipe(Effect.provide(fake.apiLayer));
    },
  );
});
