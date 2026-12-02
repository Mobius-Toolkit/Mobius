import { BunHttpServer } from "@effect/platform-bun";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";
import { createPublicKey, createVerify, type KeyObject } from "node:crypto";

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly ifNoneMatch: string | undefined;
}

export interface FakeRepository {
  // The name is "owner/name".
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly cloneUrl: string;
}

export interface FakeInstallation {
  readonly id: number;
  readonly appId: number;
  readonly account: { readonly login: string; readonly type: "User" | "Organization" };
  readonly repositories: ReadonlyArray<FakeRepository>;
}

export interface IssuedToken {
  readonly installationId: number;
  readonly expiresAt: number;
  // The permissions that the request of the token asked for. A request with no permissions asks for all.
  readonly permissions: Readonly<Record<string, string>> | undefined;
}

export interface FakePullRequest {
  // The name is "owner/name".
  readonly repository: string;
  readonly number: number;
  state: "open" | "closed";
  merged: boolean;
  // The head commit of the pull request. A push to the branch after a merge does not change it.
  readonly head: string;
}

export interface FakeFailure {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  // The documentation_url of the error body.
  readonly documentationUrl?: string;
}

export interface FakeGitHubState {
  readonly requests: Array<RecordedRequest>;
  readonly installations: Array<FakeInstallation>;
  readonly pullRequests: Array<FakePullRequest>;
  // The head commit of each branch by `branchKey`. A branch that is not in the map does not exist.
  readonly branches: Map<string, string>;
  // The reason of the 422 answer that the delete of each branch in this map gets, by `branchKey`.
  readonly refusedDeletions: Map<string, string>;
  // The answer of each request that has the method and the path of a key `METHOD /path`, with no other check.
  readonly failedRequests: Map<string, FakeFailure>;
  // The installation list of each App in this set answers 500.
  readonly failedApps: Set<number>;
  // The tokens by their value, in the order of their creation.
  readonly tokens: Map<string, IssuedToken>;
  installationTokenLife: Duration.Duration;
}

interface Route {
  readonly method: string;
  readonly pattern: URLPattern;
  readonly handler: (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

const JwtClaims = Schema.fromJsonString(Schema.Struct({ iss: Schema.Finite, exp: Schema.Finite }));
const Permissions = Schema.fromJsonString(
  Schema.Struct({ permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
);

const message = (text: string, status: number) =>
  HttpServerResponse.jsonUnsafe({ message: text }, { status });

const notFound = message("Not Found", 404);
const badCredentials = message("Bad credentials", 401);

export const branchKey = (repository: string, branch: string) => `${repository}\n${branch}`;

// The ref of the route of a branch is "heads/<branch>", also with each slash of the branch encoded.
const branchOf = (params: Readonly<Record<string, string | undefined>>) => {
  const ref = decodeURIComponent(params["0"] ?? "");
  return ref.startsWith("heads/") ? ref.slice("heads/".length) : undefined;
};

const bearer = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers["authorization"] ?? "").replace(/^(token|bearer) /i, "");

// A GET answer gets an ETag that is a hash of the body, and answers 304 when If-None-Match has it.
const answer = (request: HttpServerRequest.HttpServerRequest, body: object, status = 200) => {
  if (request.method !== "GET" || status !== 200) {
    return HttpServerResponse.jsonUnsafe(body, { status });
  }
  const etag = `"${Bun.hash(JSON.stringify(body)).toString(16)}"`;
  if (request.headers["if-none-match"] === etag) {
    return HttpServerResponse.empty({ status: 304, headers: { etag } });
  }
  return HttpServerResponse.jsonUnsafe(body, { headers: { etag } });
};

const page = <A>(request: HttpServerRequest.HttpServerRequest, items: ReadonlyArray<A>) => {
  const query = new URL(request.url, "http://x").searchParams;
  const size = Number(query.get("per_page") ?? 30);
  const start = (Number(query.get("page") ?? 1) - 1) * size;
  return items.slice(start, start + size);
};

// The App key signs the JSON Web Token of an App with RS256, its `exp` is in the future, and its `iss` is the App id.
const appOf = Effect.fn("FakeGitHub.appOf")(function* (
  request: HttpServerRequest.HttpServerRequest,
  key: KeyObject,
) {
  const [header, payload, signature] = bearer(request).split(".");
  if (header === undefined || payload === undefined || signature === undefined) {
    return undefined;
  }
  const signed = createVerify("RSA-SHA256")
    .update(`${header}.${payload}`)
    .verify(key, signature, "base64url");
  const claims = yield* Schema.decodeEffect(JwtClaims)(
    Buffer.from(payload, "base64url").toString(),
  ).pipe(Effect.option);
  const now = yield* Clock.currentTimeMillis;
  return signed && claims._tag === "Some" && claims.value.exp * 1000 > now
    ? claims.value.iss
    : undefined;
});

export const makeFakeGitHub = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const privateKey = yield* fs.readFileString(
    path.resolve(import.meta.dirname, "../../internal/testkit/testdata/app_private_key.pem"),
  );
  const publicKey = createPublicKey(privateKey);
  const state: FakeGitHubState = {
    requests: [],
    installations: [],
    pullRequests: [],
    branches: new Map(),
    refusedDeletions: new Map(),
    failedRequests: new Map(),
    failedApps: new Set(),
    tokens: new Map(),
    installationTokenLife: Duration.hours(1),
  };

  const listInstallations = Effect.fn("FakeGitHub.listInstallations")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const appId = yield* appOf(request, publicKey);
    if (appId === undefined) {
      return badCredentials;
    }
    if (state.failedApps.has(appId)) {
      return message("Server Error", 500);
    }
    const found = state.installations
      .filter((installation) => installation.appId === appId)
      .map(({ id, appId: app, account }) => ({ id, app_id: app, account }));
    return answer(request, page(request, found));
  });

  const createInstallationToken = Effect.fn("FakeGitHub.createInstallationToken")(function* (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) {
    const appId = yield* appOf(request, publicKey);
    if (appId === undefined) {
      return badCredentials;
    }
    const installation = state.installations.find(
      (candidate) => candidate.id === Number(params["id"]) && candidate.appId === appId,
    );
    if (installation === undefined) {
      return notFound;
    }
    const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    const body = yield* Schema.decodeEffect(Permissions)(text === "" ? "{}" : text).pipe(
      Effect.orElseSucceed(() => ({ permissions: undefined })),
    );
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = now + Duration.toMillis(state.installationTokenLife);
    const token = `ghs_${state.tokens.size + 1}`;
    state.tokens.set(token, {
      installationId: installation.id,
      expiresAt,
      permissions: body.permissions,
    });
    return answer(
      request,
      {
        token,
        expires_at: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      },
      201,
    );
  });

  const listInstallationRepositories = Effect.fn("FakeGitHub.listInstallationRepositories")(
    function* (request: HttpServerRequest.HttpServerRequest) {
      const issued = state.tokens.get(bearer(request));
      const now = yield* Clock.currentTimeMillis;
      if (issued === undefined || issued.expiresAt <= now) {
        return badCredentials;
      }
      const installation = state.installations.find(({ id }) => id === issued.installationId);
      const login = installation?.account.login ?? "";
      const repositories = (installation?.repositories ?? []).map((repository) => ({
        full_name: repository.fullName,
        name: repository.fullName.slice(login.length + 1),
        owner: { login },
        default_branch: repository.defaultBranch,
        clone_url: repository.cloneUrl,
      }));
      return answer(request, {
        total_count: repositories.length,
        repositories: page(request, repositories),
      });
    },
  );

  // The token of the request must be valid and belong to an installation that holds the repository.
  const repositoryOf = Effect.fn("FakeGitHub.repositoryOf")(function* (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) {
    const issued = state.tokens.get(bearer(request));
    const now = yield* Clock.currentTimeMillis;
    if (issued === undefined || issued.expiresAt <= now) {
      return undefined;
    }
    const fullName = `${params["owner"]}/${params["repo"]}`;
    const installation = state.installations.find(({ id }) => id === issued.installationId);
    return installation?.repositories.some((repository) => repository.fullName === fullName)
      ? fullName
      : undefined;
  });

  const getPullRequest = Effect.fn("FakeGitHub.getPullRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) {
    const repository = yield* repositoryOf(request, params);
    if (repository === undefined) {
      return badCredentials;
    }
    const pull = state.pullRequests.find(
      (candidate) =>
        candidate.repository === repository && candidate.number === Number(params["number"]),
    );
    if (pull === undefined) {
      return notFound;
    }
    return answer(request, {
      number: pull.number,
      state: pull.state,
      merged: pull.merged,
      head: { sha: pull.head },
    });
  });

  const getBranchRef = Effect.fn("FakeGitHub.getBranchRef")(function* (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) {
    const repository = yield* repositoryOf(request, params);
    if (repository === undefined) {
      return badCredentials;
    }
    const branch = branchOf(params);
    const sha =
      branch === undefined ? undefined : state.branches.get(branchKey(repository, branch));
    if (branch === undefined || sha === undefined) {
      return notFound;
    }
    return answer(request, { ref: `refs/heads/${branch}`, object: { type: "commit", sha } });
  });

  // A branch that does not exist and a branch in `refusedDeletions` answer 422.
  const deleteBranchRef = Effect.fn("FakeGitHub.deleteBranchRef")(function* (
    request: HttpServerRequest.HttpServerRequest,
    params: Readonly<Record<string, string | undefined>>,
  ) {
    const repository = yield* repositoryOf(request, params);
    if (repository === undefined) {
      return badCredentials;
    }
    const branch = branchOf(params);
    const key = branch === undefined ? undefined : branchKey(repository, branch);
    if (key === undefined || !state.branches.has(key)) {
      return message("Reference does not exist", 422);
    }
    const refusal = state.refusedDeletions.get(key);
    if (refusal !== undefined) {
      return message(refusal, 422);
    }
    state.branches.delete(key);
    return HttpServerResponse.empty({ status: 204 });
  });

  const routes: ReadonlyArray<Route> = [
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/app/installations" }),
      handler: listInstallations,
    },
    {
      method: "POST",
      pattern: new URLPattern({ pathname: "/app/installations/:id/access_tokens" }),
      handler: createInstallationToken,
    },
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/installation/repositories" }),
      handler: listInstallationRepositories,
    },
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/repos/:owner/:repo/pulls/:number" }),
      handler: getPullRequest,
    },
    {
      method: "GET",
      pattern: new URLPattern({ pathname: "/repos/:owner/:repo/git/ref/*" }),
      handler: getBranchRef,
    },
    {
      method: "DELETE",
      pattern: new URLPattern({ pathname: "/repos/:owner/:repo/git/refs/*" }),
      handler: deleteBranchRef,
    },
  ];

  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      state.requests.push({
        method: request.method,
        url: request.url,
        ifNoneMatch: request.headers["if-none-match"],
      });
      const pathname = new URL(request.url, "http://x").pathname;
      const failed = state.failedRequests.get(`${request.method} ${pathname}`);
      if (failed !== undefined) {
        return HttpServerResponse.jsonUnsafe(
          { message: "Failed", documentation_url: failed.documentationUrl },
          { status: failed.status, headers: failed.headers },
        );
      }
      for (const route of routes) {
        const match = route.pattern.exec({ pathname });
        if (route.method === request.method && match !== null) {
          return yield* route.handler(request, match.pathname.groups);
        }
      }
      return notFound;
    }),
  );

  if (!NetAddress.isInetAddressV4(server.address)) {
    return yield* Effect.die("The fake GitHub listens on an IPv4 address.");
  }
  return { url: `http://127.0.0.1:${server.address.port}`, state, privateKey };
});

export class FakeGitHub extends Context.Service<
  FakeGitHub,
  Effect.Success<typeof makeFakeGitHub>
>()("mobius/server/test/FakeGitHub") {
  static readonly layer = Layer.effect(FakeGitHub, makeFakeGitHub);
}
