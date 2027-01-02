import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { ApprovalCommits } from "../src/ApprovalCommits.ts";
import { Git } from "../src/Git.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { RepositoryFiles } from "../src/RepositoryFiles.ts";

const shop = "acme/shop";
const approved = "a".repeat(40);
const merge = "b".repeat(40);
const manual = "c".repeat(40);
const mainCommit = "d".repeat(40);

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const commitOf = (sha: string, parents: ReadonlyArray<string>, message: string) => ({
  sha,
  parents: parents.map((parent) => ({ sha: parent })),
  commit: { message },
});

interface Fake {
  readonly compares: Map<string, object | number>;
  readonly pullFiles: Array<string>;
  readonly commitFiles: Map<string, ReadonlyArray<string>>;
  readonly requests: Array<string>;
}

const newFake = (): Fake => ({
  compares: new Map(),
  pullFiles: [],
  commitFiles: new Map(),
  requests: [],
});

const fetchOf =
  (fake: Fake) =>
  (url: string | URL | Request): Promise<Response> => {
    const address = new URL(String(url));
    fake.requests.push(address.pathname);
    const compared = /\/compare\/(.+)$/.exec(address.pathname);
    if (compared !== null) {
      const answer = fake.compares.get(decodeURIComponent(compared[1] ?? ""));
      if (typeof answer === "number") {
        return Promise.resolve(json({ message: "refused" }, answer));
      }
      return Promise.resolve(json(answer ?? { status: "diverged", commits: [], files: [] }));
    }
    if (address.pathname.endsWith("/pulls/7/files")) {
      return Promise.resolve(
        json(
          address.searchParams.get("page") === "1"
            ? fake.pullFiles.map((filename) => ({ filename }))
            : [],
        ),
      );
    }
    const single = /\/commits\/(.+)$/.exec(address.pathname);
    if (single !== null) {
      return Promise.resolve(
        json({
          files: (fake.commitFiles.get(single[1] ?? "") ?? []).map((filename) => ({ filename })),
        }),
      );
    }
    return Promise.resolve(json({ message: "unused" }, 500));
  };

const repositoryOf = (fake: Fake): Repository => ({
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fetchOf(fake) } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
});

interface GitState {
  readonly tree: string;
  readonly resolved: ReadonlyArray<string>;
  readonly lines: Map<string, ReadonlyArray<{ file: string; text: string }>>;
}

const approvalLayer = (fake: Fake, fetched: Ref.Ref<number>, git: GitState) =>
  ApprovalCommits.layer.pipe(
    Layer.provide([
      Layer.mock(GitHub)({ repository: () => Effect.succeed(repositoryOf(fake)) }),
      Layer.mock(RepositoryFiles)({ fetch: () => Ref.update(fetched, (count) => count + 1) }),
      Layer.mock(Git)({
        mergeTree: () => Effect.succeed(git.tree),
        diffFiles: () => Effect.succeed(git.resolved),
        changedLines: (_repository, _base, head) => Effect.succeed(git.lines.get(head) ?? []),
      }),
    ]),
  );

const request = (head: string, approvedHead: string, hasReport = true) => ({
  repository: shop,
  pullRequest: 7,
  head,
  approvedHead,
  hasReport,
});

const run = <A>(
  fake: Fake,
  git: GitState,
  use: (
    service: typeof ApprovalCommits.Service,
    fetched: Ref.Ref<number>,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* () {
    const fetched = yield* Ref.make(0);
    return yield* Effect.gen(function* () {
      return yield* use(yield* ApprovalCommits, fetched);
    }).pipe(Effect.provide(approvalLayer(fake, fetched, git)));
  });

const noGit: GitState = { tree: "tree", resolved: [], lines: new Map() };

const cleanMerge = (lines: GitState["lines"]) => {
  const fake = newFake();
  fake.compares.set(`${approved}...${merge}`, {
    status: "ahead",
    commits: [
      commitOf(merge, [approved, mainCommit], "Merge main"),
      commitOf(mainCommit, [], "Change the heading"),
    ],
    files: [],
  });
  fake.compares.set(`main...${mainCommit}`, { status: "behind", commits: [], files: [] });
  fake.compares.set(`main...${approved}`, {
    status: "ahead",
    commits: [],
    files: [{ filename: "plan.txt" }],
  });
  fake.pullFiles.push("plan.txt");
  fake.commitFiles.set(mainCommit, ["plan.txt"]);
  return { fake, git: { tree: "tree", resolved: [], lines } satisfies GitState };
};

describe("the approval commits", () => {
  it.effect(
    "give no text when the task has no approved head or the head is the approved head",
    () =>
      Effect.gen(function* () {
        const fake = newFake();
        yield* run(fake, noGit, (service, fetched) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, "")), {
              text: "",
              again: false,
            });
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, merge)), {
              text: "",
              again: false,
            });
            assert.strictEqual(yield* Ref.get(fetched), 0);
            assert.deepStrictEqual(fake.requests, []);
          }),
        );
      }),
  );

  it.effect("give a line about a refused compare", () =>
    Effect.gen(function* () {
      const fake = newFake();
      fake.compares.set(`${approved}...${merge}`, 404);
      yield* run(fake, noGit, (service, fetched) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved)), {
            text: "\nMobius could not compare the approved head aaaaaaaa with the head: 404.",
            again: false,
          });
          assert.strictEqual(yield* Ref.get(fetched), 1);
        }),
      );
    }),
  );

  it.effect("fail on a 5xx answer of the compare", () =>
    Effect.gen(function* () {
      const fake = newFake();
      fake.compares.set(`${approved}...${merge}`, 500);
      yield* run(fake, noGit, (service) =>
        Effect.gen(function* () {
          const failure = yield* service.approvedHead(request(merge, approved)).pipe(Effect.flip);
          assert.strictEqual(failure._tag, "ApprovalCommitsFailed");
        }),
      );
    }),
  );

  it.effect("tell that the approved head is not in the history of the head", () =>
    Effect.gen(function* () {
      const fake = newFake();
      fake.compares.set(`${approved}...${merge}`, { status: "diverged", commits: [], files: [] });
      yield* run(fake, noGit, (service) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved)), {
            text: "\nMobius or the Lead approved the head aaaaaaaa before. It is not in the history of the head, so the change can differ.",
            again: false,
          });
        }),
      );
    }),
  );

  it.effect("name a commit that is no merge of the default branch", () =>
    Effect.gen(function* () {
      const fake = newFake();
      fake.compares.set(`${approved}...${manual}`, {
        status: "ahead",
        commits: [commitOf(manual, [approved], "Change the plan\n\nA longer text.")],
        files: [],
      });
      fake.compares.set(`main...${approved}`, {
        status: "ahead",
        commits: [],
        files: [{ filename: "plan.txt" }],
      });
      fake.pullFiles.push("plan.txt");
      yield* run(fake, noGit, (service) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* service.approvedHead(request(manual, approved)), {
            text:
              "\nMobius or the Lead approved the head aaaaaaaa before. Commits after it:" +
              "\n- cccccccc Change the plan" +
              "\nThe change of the pull request can differ from the approved head:" +
              "\n- cccccccc is not a merge of main",
            again: false,
          });
        }),
      );
    }),
  );

  describe("for a clean merge of the default branch that changes a file of the pull request", () => {
    const line = { file: "plan.txt", text: "+cents" };
    const head =
      "\nMobius or the Lead approved the head aaaaaaaa before. Commits after it:" +
      "\n- bbbbbbbb Merge main (merge of main)" +
      "\nCommits of main that these merges brought in:" +
      "\n- dddddddd Change the heading";

    it.effect("allow the approval again when the changed lines are the same", () =>
      Effect.gen(function* () {
        const { fake, git } = cleanMerge(
          new Map([
            [approved, [line]],
            [merge, [line]],
          ]),
        );
        yield* run(fake, git, (service) =>
          Effect.gen(function* () {
            const text =
              head +
              "\nThe change of the pull request is the same as at the approved head:" +
              "\n- bbbbbbbb is a clean merge, and the changed lines of the pull request are the same";
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved)), {
              text,
              again: true,
            });
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved, false)), {
              text,
              again: false,
            });
          }),
        );
      }),
    );

    it.effect("refuse the approval again when the changed lines differ", () =>
      Effect.gen(function* () {
        const { fake, git } = cleanMerge(
          new Map([
            [approved, [line]],
            [merge, []],
          ]),
        );
        yield* run(fake, git, (service) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved)), {
              text:
                head +
                "\nThe change of the pull request can differ from the approved head:" +
                "\n- bbbbbbbb is a clean merge, and the changed lines of the pull request differ",
              again: false,
            });
          }),
        );
      }),
    );

    it.effect("refuse the approval again when the merge holds a hand resolution", () =>
      Effect.gen(function* () {
        const { fake } = cleanMerge(new Map());
        yield* run(fake, { tree: "tree", resolved: ["plan.txt"], lines: new Map() }, (service) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* service.approvedHead(request(merge, approved)), {
              text:
                head +
                "\nThe change of the pull request can differ from the approved head:" +
                "\n- bbbbbbbb holds a hand resolution in plan.txt",
              again: false,
            });
          }),
        );
      }),
    );
  });
});
