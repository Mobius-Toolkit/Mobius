import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { ConfigProvider, Duration, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { GitHub, GitHubError, type Repository } from "../src/GitHub.ts";
import { FakeGitHub, type FakeInstallation } from "./FakeGitHub.ts";
import { testDatabase } from "./testDatabase.ts";

const pollInterval = Duration.seconds(30);

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
);

const configuration = Layer.unwrap(
  FakeGitHub.pipe(
    Effect.map((fake) =>
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          MOBIUS_GITHUB_API_URL: fake.url,
          MOBIUS_POLL_SECONDS: Duration.toSeconds(pollInterval),
        }),
      ),
    ),
  ),
);

const gitHub = GitHub.layer.pipe(
  Layer.provideMerge(configuration),
  Layer.provideMerge(FakeGitHub.layer),
  Layer.provideMerge(database),
  Layer.provide(BunServices.layer),
);

const addApp = Effect.fn("addApp")(function* (appId: number, slug: string) {
  const sql = yield* SqlClient.SqlClient;
  const fake = yield* FakeGitHub;
  yield* sql`INSERT INTO github_apps (app_id, slug, private_key, client_id, client_secret)
    VALUES (${appId}, ${slug}, ${fake.privateKey}, '', '')`;
});

const repositoryOf = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  cloneUrl: `https://github.test/${fullName}.git`,
});

const installationOf = (
  id: number,
  appId: number,
  login: string,
  fullNames: ReadonlyArray<string>,
): FakeInstallation => ({
  id,
  appId,
  account: { login, type: "Organization" },
  repositories: fullNames.map(repositoryOf),
});

const twoApps = Effect.fn("twoApps")(function* () {
  const fake = yield* FakeGitHub;
  yield* addApp(7, "mobius-one");
  yield* addApp(8, "mobius-two");
  fake.state.installations.push(
    installationOf(1, 7, "acme", ["acme/shop", "acme/blog"]),
    installationOf(2, 8, "plants", ["plants/garden"]),
  );
});

const namesOf = (repositories: ReadonlyArray<Repository>) =>
  repositories.map((repository) => repository.fullName);

const requestsFor = (fake: typeof FakeGitHub.Service, method: string, path: string) =>
  fake.state.requests.filter(
    (request) => request.method === method && request.url.startsWith(path),
  );

const firstRepository = Effect.fn("firstRepository")(function* () {
  const github = yield* GitHub;
  const [repository] = yield* github.repositories();
  if (repository === undefined) {
    return yield* Effect.die("The list has no repository.");
  }
  return repository;
});

const listRepositories = (repository: Repository) =>
  Effect.tryPromise({
    try: () =>
      repository.octokit.request("GET /installation/repositories", { per_page: 100, page: 1 }),
    catch: (cause) => new GitHubError({ cause }),
  });

layer(gitHub, { buildPerTest: true })("GitHub", (it) => {
  it.effect("the list holds the repositories of two Apps", () =>
    Effect.gen(function* () {
      const github = yield* GitHub;
      yield* twoApps();

      const repositories = yield* github.repositories();

      assert.deepStrictEqual(
        repositories.map(({ fullName, defaultBranch, cloneUrl, appId, appSlug }) => ({
          fullName,
          defaultBranch,
          cloneUrl,
          appId,
          appSlug,
        })),
        [
          { ...repositoryOf("acme/shop"), appId: 7, appSlug: "mobius-one" },
          { ...repositoryOf("acme/blog"), appId: 7, appSlug: "mobius-one" },
          { ...repositoryOf("plants/garden"), appId: 8, appSlug: "mobius-two" },
        ],
      );
      const found = yield* github.repository("plants/garden");
      assert.strictEqual(found.appSlug, "mobius-two");
      assert.strictEqual(found.owner, "plants");
      assert.strictEqual(found.name, "garden");
      const error = yield* github.repository("plants/missing").pipe(Effect.flip);
      assert.strictEqual(error._tag, "UnknownRepository");
    }),
  );

  it.effect("the list is read again only after the poll interval", () =>
    Effect.gen(function* () {
      const github = yield* GitHub;
      const fake = yield* FakeGitHub;
      yield* twoApps();
      yield* github.repositories();

      yield* TestClock.adjust(Duration.subtract(pollInterval, Duration.millis(1)));
      yield* github.repositories();
      assert.strictEqual(requestsFor(fake, "GET", "/app/installations").length, 2);

      yield* TestClock.adjust(Duration.millis(1));
      yield* github.repositories();
      assert.strictEqual(requestsFor(fake, "GET", "/app/installations").length, 4);
    }),
  );

  it.effect("after a failed read of one App the list keeps its last repositories", () =>
    Effect.gen(function* () {
      const github = yield* GitHub;
      const fake = yield* FakeGitHub;
      yield* twoApps();
      yield* github.repositories();
      fake.state.failedApps.add(7);
      fake.state.installations[0] = installationOf(1, 7, "acme", ["acme/new"]);
      fake.state.installations[1] = installationOf(2, 8, "plants", [
        "plants/garden",
        "plants/seeds",
      ]);

      yield* TestClock.adjust(pollInterval);
      const repositories = yield* github.repositories();

      assert.deepStrictEqual(namesOf(repositories), [
        "acme/shop",
        "acme/blog",
        "plants/garden",
        "plants/seeds",
      ]);
    }),
  );

  it.effect("a second token before the expiry gives the same token with no new request", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();
      const tokenRequests = () => requestsFor(fake, "POST", "/app/installations/1/access_tokens");
      const before = tokenRequests().length;

      const first = yield* repository.token();
      const second = yield* repository.token();

      assert.strictEqual(first, second);
      assert.strictEqual(tokenRequests().length, before);
    }),
  );

  it.effect("a token that expires within one minute gets a new token", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();
      const first = yield* repository.token();

      yield* TestClock.adjust(
        Duration.subtract(fake.state.installationTokenLife, Duration.seconds(61)),
      );
      assert.strictEqual(yield* repository.token(), first);

      yield* TestClock.adjust(Duration.seconds(1));
      assert.notStrictEqual(yield* repository.token(), first);
    }),
  );

  it.effect("the read token asks for the read-only permissions", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();

      const writeToken = yield* repository.token();
      const readToken = yield* repository.readToken();

      assert.notStrictEqual(readToken, writeToken);
      assert.deepStrictEqual(fake.state.tokens.get(readToken)?.permissions, {
        contents: "read",
        issues: "read",
        pull_requests: "read",
        checks: "read",
        actions: "read",
        metadata: "read",
      });
      assert.strictEqual(fake.state.tokens.get(writeToken)?.permissions, undefined);
      assert.strictEqual(yield* repository.readToken(), readToken);
    }),
  );

  it.effect("a second GET of a URL sends If-None-Match and a 304 answer gives the kept body", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();
      const before = requestsFor(fake, "GET", "/installation/repositories");

      const response = yield* listRepositories(repository);

      const sent = requestsFor(fake, "GET", "/installation/repositories").slice(before.length);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(before[0]?.ifNoneMatch, undefined);
      assert.isString(sent[0]?.ifNoneMatch);
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(
        response.data.repositories.map((found) => found.full_name),
        ["acme/shop", "acme/blog"],
      );
    }),
  );

  it.effect("a POST passes unchanged", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();
      yield* listRepositories(repository);

      const error = yield* Effect.tryPromise({
        try: () => repository.octokit.request("POST /installation/repositories", {}),
        catch: (cause) => new GitHubError({ cause }),
      }).pipe(Effect.flip);

      assert.include(String(error.cause), "Not Found");
      const posts = requestsFor(fake, "POST", "/installation/repositories");
      assert.deepStrictEqual(
        posts.map(({ ifNoneMatch }) => ifNoneMatch),
        [undefined],
      );
    }),
  );

  it.effect("an entry that no request used for one hour is removed", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      yield* twoApps();
      const repository = yield* firstRepository();
      const before = requestsFor(fake, "GET", "/installation/repositories");

      yield* TestClock.adjust(Duration.hours(1));
      yield* listRepositories(repository);

      const sent = requestsFor(fake, "GET", "/installation/repositories").slice(before.length);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]?.ifNoneMatch, undefined);
    }),
  );
});
