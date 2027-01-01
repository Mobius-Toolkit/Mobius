import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { ProposeSkillRequest } from "../src/api/Skills.ts";
import type { SkillUsageAnswer } from "../src/api/SkillUsage.ts";
import { Changelog } from "../src/Changelog.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSkills } from "../src/GoSkills.ts";
import { GoSocketError } from "../src/GoSocket.ts";
import { Memory } from "../src/Memory.ts";
import { SkillProposals } from "../src/SkillProposals.ts";
import { SkillReview } from "../src/SkillReview.ts";
import { SkillUsage } from "../src/SkillUsage.ts";
import { testDatabase } from "./testDatabase.ts";

interface LeadEvent {
  readonly workstreamRepository: string;
  readonly workstream: number;
  readonly kind: string;
  readonly text: string;
  readonly at?: string;
}

interface Posted {
  readonly organization: string;
  readonly text: string;
}

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

const repositoryOf = (fullName: string, fetch: Fetch): Repository => ({
  fullName,
  owner: fullName.split("/")[0] ?? "",
  name: fullName.split("/")[1] ?? "",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
});

const unusedFetch = () => Promise.resolve(jsonResponse({ message: "Not Found" }, 404));

const githubOf = (repositories: ReadonlyArray<Repository>) =>
  Layer.mock(GitHub)({ repositories: () => Effect.succeed(repositories) });

const fakeGo = Effect.gen(function* () {
  const events = yield* Ref.make<ReadonlyArray<LeadEvent>>([]);
  const posts = yield* Ref.make<ReadonlyArray<Posted>>([]);
  const failing = yield* Ref.make(false);
  const layer = Layer.succeed(
    GoSkills,
    GoSkills.of({
      addLeadEvent: (event) => Ref.update(events, (all) => [...all, event]),
      postChangelog: (organization, text) =>
        Ref.get(failing).pipe(
          Effect.flatMap((fails) =>
            fails
              ? Effect.fail(new GoSocketError({ message: "no chat" }))
              : Ref.update(posts, (all) => [...all, { organization, text }]),
          ),
        ),
    }),
  );
  return { events, posts, failing, layer };
});

const addWorkstream = (repository: string, number: number, skills: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO workstreams (repository, number, title, state, skills)
      VALUES (${repository}, ${number}, 'Skills', 'open', ${skills ? 1 : 0})`;
  });

const files = [
  { path: "SKILL.md", content: "---\nname: probe\n---\nUse it.\n" },
  { path: "run.sh", content: "echo ```\n" },
];

const proposal = {
  name: "probe",
  reason: "It probes.",
  repository: "",
  files,
};

const request = (overrides: Partial<typeof ProposeSkillRequest.Type> = {}) => ({
  session: 7,
  role: "implementer",
  organization: "owner",
  repository: "owner/shop",
  issue: 41,
  repeated: false,
  proposal,
  ...overrides,
});

const changed = (change: Partial<typeof proposal>) => ({
  proposal: { ...proposal, ...change },
});

const proposalsLayer = Effect.gen(function* () {
  const go = yield* fakeGo;
  const layer = SkillProposals.layer.pipe(
    Layer.provide([
      go.layer,
      githubOf([repositoryOf("owner/shop", unusedFetch), repositoryOf("other/shop", unusedFetch)]),
    ]),
    Layer.provideMerge(database),
  );
  return { go, layer };
});

describe("the skill proposals", () => {
  it.effect("send the proposal to the Lead of the Skills Workstream with the lowest number", () =>
    Effect.gen(function* () {
      const { go, layer } = yield* proposalsLayer;
      yield* Effect.gen(function* () {
        yield* addWorkstream("owner/shop", 30, true);
        yield* addWorkstream("owner/shop", 20, true);
        yield* addWorkstream("owner/shop", 10, false);
        yield* addWorkstream("other/shop", 5, true);
        const answer = yield* (yield* SkillProposals).propose(request());
        assert.strictEqual(answer.refused, "");
        assert.include(answer.text, "(owner/shop#20)");
        const [event] = yield* Ref.get(go.events);
        assert.strictEqual(event?.workstream, 20);
        assert.strictEqual(event?.kind, "skill_proposal");
        assert.strictEqual(
          event?.text,
          'Proposal for the skill "probe".\n\nReason: It probes.\n\nSession 7, role implementer, repository owner/shop, issue owner/shop#41.\n\nFolder: probe/\n\nFile SKILL.md:\n```\n---\nname: probe\n---\nUse it.\n\n```\n\nFile run.sh:\n````\necho ```\n\n````',
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("name the folder of the repository", () =>
    Effect.gen(function* () {
      const { go, layer } = yield* proposalsLayer;
      yield* Effect.gen(function* () {
        yield* addWorkstream("owner/shop", 20, true);
        yield* (yield* SkillProposals).propose(
          request({ proposal: { ...proposal, repository: "owner/shop" } }),
        );
        const [event] = yield* Ref.get(go.events);
        assert.include(event?.text ?? "", "\n\nFolder: repos/shop/probe/\n\n");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("refuse an invalid proposal, a repeat, a foreign repository and no Workstream", () =>
    Effect.gen(function* () {
      const { go, layer } = yield* proposalsLayer;
      yield* Effect.gen(function* () {
        const proposals = yield* SkillProposals;
        const refusedBy = (overrides: Partial<typeof ProposeSkillRequest.Type>) =>
          proposals.propose(request(overrides)).pipe(Effect.map((answer) => answer.refused));

        assert.strictEqual(
          yield* refusedBy(changed({ name: "Bad Name" })),
          "name must match ^[a-z0-9][a-z0-9-]*$.",
        );
        assert.strictEqual(yield* refusedBy(changed({ reason: " " })), "reason must not be empty.");
        assert.strictEqual(
          yield* refusedBy(changed({ files: [{ path: "a.md", content: "" }] })),
          "files must have SKILL.md.",
        );
        assert.strictEqual(
          yield* refusedBy(changed({ files: [...files, { path: "../x", content: "" }] })),
          'The path "../x" must be relative to the skill folder and must not have a .. part.',
        );
        assert.strictEqual(
          yield* refusedBy(changed({ files: [...files, { path: "/x", content: "" }] })),
          'The path "/x" must be relative to the skill folder and must not have a .. part.',
        );
        assert.strictEqual(
          yield* refusedBy(changed({ files: [...files, files[1] ?? files[0]!] })),
          'The path "run.sh" occurs two times.',
        );
        assert.strictEqual(
          yield* refusedBy(changed({ files: [{ path: "SKILL.md", content: "x".repeat(50000) }] })),
          "The paths and the contents of files have 50008 characters. The maximum is 50000.",
        );
        assert.strictEqual(
          yield* refusedBy({ repeated: true }),
          'You already sent this proposal for the skill "probe" in this session. Do not call propose_skill again with the same input.',
        );
        assert.strictEqual(
          yield* refusedBy(changed({ repository: "other/shop" })),
          "other/shop is not in the organization owner.",
        );
        assert.strictEqual(
          yield* refusedBy(changed({ repository: "owner/hidden" })),
          "The Mobius App has no access to owner/hidden.",
        );
        assert.strictEqual(
          yield* refusedBy({}),
          "owner has no open Workstream with the label mobius:skills.",
        );
        assert.deepStrictEqual(yield* Ref.get(go.events), []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("store a rejection only for the Lead of the Skills Workstream", () =>
    Effect.gen(function* () {
      const { layer } = yield* proposalsLayer;
      yield* Effect.gen(function* () {
        yield* addWorkstream("owner/shop", 20, true);
        const proposals = yield* SkillProposals;
        const rejection = {
          lead: true,
          organization: "owner",
          repository: "owner/shop",
          workstream: 20,
          name: "probe",
          reason: "Too narrow.",
        };

        const other = yield* proposals.reject({ ...rejection, workstream: 21 });
        assert.strictEqual(
          other.refused,
          'Only the Lead of the Workstream "Skills" (#20) can reject a skill proposal.',
        );
        const notLead = yield* proposals.reject({ ...rejection, lead: false });
        assert.include(notLead.refused, "Only the Lead");
        assert.strictEqual(yield* proposals.rejectionsSection("owner"), "");

        const done = yield* proposals.reject(rejection);
        assert.strictEqual(done.refused, "");
        yield* proposals.reject({ ...rejection, name: "apple", reason: "Duplicate." });
        yield* proposals.reject({ ...rejection, reason: "Still too narrow." });
        assert.strictEqual(
          yield* proposals.rejectionsSection("owner"),
          '# Rejected skill proposals\n\nEach line has the name of the skill folder and the reason of the Lead of the Workstream "Skills" for the rejection.\n\n- apple: Duplicate.\n- probe: Still too narrow.\n\n',
        );
        assert.strictEqual(yield* proposals.rejectionsSection("other"), "");
      }).pipe(Effect.provide(layer));
    }),
  );
});

const usage = (problems: ReadonlyArray<string>): typeof SkillUsageAnswer.Type => ({
  found: true,
  text: "Skill usage.\n",
  folders: [
    { folder: "crowded", problems: [] },
    { folder: "idle", problems },
  ],
  roles: [
    {
      skill: "crowded",
      harness: "claude-code",
      role: "implementer",
      source: "copied",
      had: 20,
      used: 1,
    },
    { skill: "crowded", harness: "devin", role: "implementer", source: "copied", had: 5, used: 0 },
    { skill: "idle", harness: "claude-code", role: "reviewer", source: "copied", had: 5, used: 0 },
    { skill: "found", harness: "claude-code", role: "lead", source: "harness", had: 0, used: 3 },
    { skill: "few", harness: "claude-code", role: "lead", source: "harness", had: 0, used: 2 },
    { skill: "crowded", harness: "dsh", role: "implementer", source: "copied", had: 40, used: 0 },
  ],
});

const reviewLayer = (answer: typeof SkillUsageAnswer.Type) =>
  Effect.gen(function* () {
    const go = yield* fakeGo;
    const asked = yield* Ref.make<
      ReadonlyArray<{ organization: string; from: string; to: string }>
    >([]);
    const layer = SkillReview.layer.pipe(
      Layer.provide([
        go.layer,
        githubOf([
          repositoryOf("owner/shop", unusedFetch),
          repositoryOf("owner/mobius-skills", unusedFetch),
        ]),
        Layer.mock(SkillUsage)({
          usage: ({ organization, from, to }) =>
            Ref.update(asked, (all) => [...all, { organization, from, to }]).pipe(
              Effect.as(answer),
            ),
        }),
      ]),
      Layer.provideMerge(database),
    );
    return { go, asked, layer };
  });

const now = "2027-02-08T12:00:00.5Z";
const review = (repositories: ReadonlyArray<string>) => ({
  repositories,
  now,
  unrecorded: ["dsh"],
});

describe("the skill review", () => {
  it.effect("adds one review each week with the sections of the rules", () =>
    Effect.gen(function* () {
      const { go, asked, layer } = yield* reviewLayer(usage(["the file has no frontmatter"]));
      yield* Effect.gen(function* () {
        yield* addWorkstream("owner/shop", 20, true);
        const reviews = yield* SkillReview;

        yield* reviews.review(review(["owner/shop", "owner/mobius-skills"]));
        const [event] = yield* Ref.get(go.events);
        assert.strictEqual(event?.kind, "skill_review");
        assert.strictEqual(event?.workstream, 20);
        assert.strictEqual(event?.at, now);
        assert.strictEqual(
          event?.text,
          `Weekly review of the skills for the last 30 days.

Skill usage.

## Many copies, few uses

The role got the skill in 20 or more sessions, and used it in less than 10% of them.

- crowded/, role implementer: Had 25, Used 1

## No use in 30 days

No role used the skill.

- idle/

## Used with no copy

The role used the skill of the source harness in 3 or more sessions.

- found, role lead: Used 3

## Skills with a problem in the frontmatter

Mobius cannot read the frontmatter or metadata.roles of the skill, or metadata.roles has a name that is not a role. A skill with no valid metadata.roles goes to each role.

- idle/: the file has no frontmatter
`,
        );
        assert.deepStrictEqual(yield* Ref.get(asked), [
          {
            organization: "owner",
            from: "2027-01-09T12:00:00.500Z",
            to: "2027-02-08T12:00:00.500Z",
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("says None for a rule with no skill, and adds no second review within a week", () =>
    Effect.gen(function* () {
      const { go, layer } = yield* reviewLayer({ found: true, text: "", folders: [], roles: [] });
      yield* Effect.gen(function* () {
        yield* addWorkstream("owner/shop", 20, true);
        const sql = yield* SqlClient.SqlClient;
        const reviews = yield* SkillReview;

        yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time)
          VALUES ('owner/shop', 20, 'skill_review', 'old', '2027-02-02T12:00:00.5Z')`;
        yield* reviews.review(review(["owner/shop"]));
        assert.deepStrictEqual(yield* Ref.get(go.events), []);

        yield* sql`DELETE FROM lead_events`;
        yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time)
          VALUES ('owner/shop', 20, 'skill_review', 'old', '2027-02-01T12:00:00.5Z')`;
        yield* reviews.review(review(["owner/shop"]));
        const [event] = yield* Ref.get(go.events);
        assert.strictEqual(event?.text.split("None\n").length, 5);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "adds no review for an organization with no Skills Workstream or no skill repository",
    () =>
      Effect.gen(function* () {
        const { go, layer } = yield* reviewLayer(usage([]));
        yield* Effect.gen(function* () {
          yield* addWorkstream("other/shop", 5, true);
          yield* addWorkstream("owner/shop", 20, false);
          yield* (yield* SkillReview).review(review(["owner/shop", "other/shop"]));
          assert.deepStrictEqual(yield* Ref.get(go.events), []);
        }).pipe(Effect.provide(layer));
      }),
  );
});

const commit = (message: string) => ({ commit: { message } });

interface FakeMobius {
  readonly commits: Array<ReturnType<typeof commit>>;
  readonly closing: Map<number, ReadonlyArray<number>>;
  readonly requests: Array<string>;
}

const fakeMobiusFetch =
  (fake: FakeMobius): Fetch =>
  (url, init) => {
    const address = new URL(String(url));
    fake.requests.push(`${init?.method ?? "GET"} ${address.pathname}`);
    if (address.pathname === "/repos/Mobius-Toolkit/Mobius/compare/v1...v2") {
      const page = Number(address.searchParams.get("page") ?? "1");
      const size = Number(address.searchParams.get("per_page") ?? "30");
      return Promise.resolve(
        jsonResponse({ commits: fake.commits.slice((page - 1) * size, page * size) }),
      );
    }
    if (address.pathname === "/graphql") {
      const pulls: Record<string, object | null> = {};
      for (const [number, issues] of fake.closing) {
        pulls[`pr${number}`] = {
          closingIssuesReferences: { nodes: issues.map((issue) => ({ number: issue })) },
        };
      }
      return Promise.resolve(jsonResponse({ data: { repository: pulls } }));
    }
    return unusedFetch();
  };

const changelogLayer = (fake: FakeMobius, paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const go = yield* fakeGo;
    const fetch = fakeMobiusFetch(fake);
    const layer = Changelog.layer.pipe(
      Layer.provide([
        go.layer,
        githubOf([repositoryOf("a/shop", fetch), repositoryOf("b/shop", fetch)]),
        Layer.mock(Memory)({
          paths: (repositories) =>
            Effect.succeed(
              paths.filter((path) => repositories.some((name) => path.endsWith(`${name}.md`))),
            ),
        }),
      ]),
      Layer.provideMerge(database),
    );
    return { go, layer };
  });

const newFake = (): FakeMobius => ({ commits: [], closing: new Map(), requests: [] });

describe("the changelog", () => {
  it.effect("keeps the first release and sends nothing", () =>
    Effect.gen(function* () {
      const { go, layer } = yield* changelogLayer(newFake(), []);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const changelog = yield* Changelog;
        yield* changelog.send("");
        assert.deepStrictEqual(yield* sql`SELECT tag FROM last_release`, []);
        yield* changelog.send("v1");
        assert.deepStrictEqual(yield* sql`SELECT tag FROM last_release`, [{ tag: "v1" }]);
        assert.deepStrictEqual(yield* Ref.get(go.posts), []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("sends the lines of one changelog to each organization one time", () => {
    const fake = newFake();
    fake.commits.push(
      commit("Fix a bug (#10)\n\nThe body."),
      commit("Add a thing (#11)"),
      commit("Plain subject"),
    );
    fake.closing.set(10, [7, 8]);
    return Effect.gen(function* () {
      const { go, layer } = yield* changelogLayer(fake, ["memory/b/shop.md"]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const changelog = yield* Changelog;
        yield* sql`INSERT INTO last_release (id, tag) VALUES (1, 'v1')`;

        yield* changelog.send("v2");
        const lines = "- #10 Fix a bug (closes #7, #8)\n- #11 Add a thing\n- Plain subject";
        assert.deepStrictEqual(yield* Ref.get(go.posts), [
          { organization: "a", text: `Changelog from v1 to v2\n\n2 pull requests.\n\n${lines}\n` },
          {
            organization: "b",
            text: `Changelog from v1 to v2\n\n2 pull requests.\n\n${lines}\n\nMemory files:\n- memory/b/shop.md\n`,
          },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT tag FROM last_release`, [{ tag: "v2" }]);

        yield* changelog.send("v2");
        assert.strictEqual((yield* Ref.get(go.posts)).length, 2);
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect(
    "keeps the release and sends again to the organization that has no chat message",
    () => {
      const fake = newFake();
      fake.commits.push(commit("Plain subject"));
      return Effect.gen(function* () {
        const { go, layer } = yield* changelogLayer(fake, []);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const changelog = yield* Changelog;
          yield* sql`INSERT INTO last_release (id, tag) VALUES (1, 'v1')`;
          yield* sql`INSERT INTO release_changelogs (organization, tag, sent_at) VALUES ('a', 'v2', 'x')`;
          yield* Ref.set(go.failing, true);

          yield* changelog.send("v2");
          assert.deepStrictEqual(yield* Ref.get(go.posts), []);
          assert.deepStrictEqual(yield* sql`SELECT tag FROM last_release`, [{ tag: "v1" }]);

          yield* Ref.set(go.failing, false);
          yield* changelog.send("v2");
          assert.deepStrictEqual(
            (yield* Ref.get(go.posts)).map((post) => post.organization),
            ["b"],
          );
          assert.deepStrictEqual(yield* sql`SELECT tag FROM last_release`, [{ tag: "v2" }]);
        }).pipe(Effect.provide(layer));
      });
    },
  );

  it.effect("reads more than one page of the comparison", () => {
    const fake = newFake();
    for (let number = 1; number <= 130; number++) {
      fake.commits.push(commit(`Change ${number}`));
    }
    return Effect.gen(function* () {
      const { go, layer } = yield* changelogLayer(fake, []);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO last_release (id, tag) VALUES (1, 'v1')`;
        yield* (yield* Changelog).send("v2");
        const [post] = yield* Ref.get(go.posts);
        assert.include(post?.text ?? "", "- Change 130\n");
        assert.include(post?.text ?? "", "\n\n0 pull requests.\n\n- Change 1\n");
      }).pipe(Effect.provide(layer));
    });
  });
});
