import { Octokit } from "@octokit/core";
import { Effect } from "effect";
import type { Repository } from "../src/GitHub.ts";

export interface FakeIssue {
  readonly id: number;
  readonly repository: string;
  readonly number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  stateReason: string | null;
  labels: Array<string>;
  readonly user: string;
  readonly createdAt: string;
  closedAt: string | null;
  // The keys of the sub-issues, in the order of their add.
  subIssues: Array<string>;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
}

const issueKey = (repository: string, number: number) => `${repository}#${number}`;

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const message = (text: string, status: number) => json({ message: text }, status);

const timeOf = (tick: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, tick)).toISOString();

// FakeSubIssues is a stateful GitHub with issues, labels, closes and sub-issues. It answers the requests of an Octokit
// client that its `fetch` gives, and it keeps no other state than the fields below.
export const makeFakeSubIssues = (appSlug: string) => {
  const issues = new Map<string, FakeIssue>();
  const requests: Array<FakeRequest> = [];
  let tick = 0;
  let nextId = 1000;

  // The issue of a key in this set answers 410 to a read.
  const goneIssues = new Set<string>();
  // A key in this set is a parent whose sub-issue adds answer 500.
  const failedAdds = new Set<string>();
  // A key in this set is a parent whose sub-issue adds answer 422.
  const refusedAdds = new Set<string>();
  // A key in this set is an issue whose close answers 500.
  const failedCloses = new Set<string>();
  const state = {
    // Each add of an open issue below an issue with the label mobius:bucket answers 422.
    refuseOpenBucketAdds: false,
    // The next creates of an issue make the issue and answer 500.
    lostCreateAnswers: 0,
  };

  const add = (repository: string, number: number, title: string, user = "owner") => {
    tick++;
    const issue: FakeIssue = {
      id: nextId++,
      repository,
      number,
      title,
      body: "",
      state: "open",
      stateReason: null,
      labels: [],
      user,
      createdAt: timeOf(tick),
      closedAt: null,
      subIssues: [],
    };
    issues.set(issueKey(repository, number), issue);
    return issue;
  };

  const get = (repository: string, number: number) => issues.get(issueKey(repository, number));

  const found = (repository: string, number: number) => {
    const issue = get(repository, number);
    if (issue === undefined) {
      throw new Error(`no issue ${repository}#${number}`);
    }
    return issue;
  };

  const unlink = (child: FakeIssue) => {
    const key = issueKey(child.repository, child.number);
    for (const issue of issues.values()) {
      issue.subIssues = issue.subIssues.filter((sub) => sub !== key);
    }
  };

  const link = (parent: FakeIssue, child: FakeIssue) => {
    unlink(child);
    parent.subIssues.push(issueKey(child.repository, child.number));
  };

  const close = (issue: FakeIssue, reason: string) => {
    tick++;
    issue.state = "closed";
    issue.stateReason = reason;
    issue.closedAt = timeOf(tick);
  };

  const view = (issue: FakeIssue) => ({
    id: issue.id,
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    state_reason: issue.stateReason,
    labels: issue.labels.map((name) => ({ name })),
    user: { login: issue.user },
    created_at: issue.createdAt,
    closed_at: issue.closedAt,
    repository_url: `http://github.test/repos/${issue.repository}`,
  });

  const parentOf = (child: FakeIssue) => {
    const key = issueKey(child.repository, child.number);
    return [...issues.values()].find((issue) => issue.subIssues.includes(key));
  };

  const handle = async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    const method = init?.method ?? "GET";
    requests.push({ method, path: target.pathname });
    const match = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?(?:\/(parent|sub_issues))?$/.exec(
      target.pathname,
    );
    if (match === null) {
      return message("Not Found", 404);
    }
    const [, repository = "", numberText, part] = match;
    const body = typeof init?.body === "string" ? init.body : "{}";
    if (numberText === undefined) {
      if (method === "GET") {
        return json(
          [...issues.values()]
            .filter((issue) => issue.repository === repository)
            .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
            .map(view),
        );
      }
      const request: { title: string; body: string; labels: Array<string> } = JSON.parse(body);
      const number = Math.max(0, ...[...issues.values()].map((issue) => issue.number)) + 1;
      const issue = add(repository, number, request.title, `${appSlug}[bot]`);
      issue.body = request.body;
      issue.labels = request.labels;
      if (state.lostCreateAnswers > 0) {
        state.lostCreateAnswers--;
        return message("Server Error", 500);
      }
      return json(view(issue), 201);
    }
    const number = Number(numberText);
    const key = issueKey(repository, number);
    const issue = issues.get(key);
    if (issue === undefined) {
      return message("Not Found", 404);
    }
    if (part === undefined && method === "GET") {
      return goneIssues.has(key) ? message("Gone", 410) : json(view(issue));
    }
    if (part === undefined) {
      if (failedCloses.has(key)) {
        return message("Server Error", 500);
      }
      const request: { state_reason: string } = JSON.parse(body);
      close(issue, request.state_reason);
      return json(view(issue));
    }
    if (part === "parent") {
      const parent = parentOf(issue);
      return parent === undefined ? message("Not Found", 404) : json(view(parent));
    }
    if (method === "GET") {
      const size = Number(target.searchParams.get("per_page") ?? 30);
      const start = (Number(target.searchParams.get("page") ?? 1) - 1) * size;
      const subs = issue.subIssues.flatMap((sub) => {
        const child = issues.get(sub);
        return child === undefined ? [] : [view(child)];
      });
      return json(subs.slice(start, start + size));
    }
    if (failedAdds.has(key)) {
      return message("Server Error", 500);
    }
    if (refusedAdds.has(key)) {
      return message("Validation Failed", 422);
    }
    const request: { sub_issue_id: number } = JSON.parse(body);
    const child = [...issues.values()].find((candidate) => candidate.id === request.sub_issue_id);
    if (child === undefined) {
      return message("Not Found", 404);
    }
    if (
      state.refuseOpenBucketAdds &&
      child.state === "open" &&
      issue.labels.includes("mobius:bucket")
    ) {
      return message("Depth limit exceeded", 422);
    }
    const childKey = issueKey(child.repository, child.number);
    if (issue.subIssues.length >= 100 && !issue.subIssues.includes(childKey)) {
      return message("Parent cannot have more than 100 sub-issues", 422);
    }
    link(issue, child);
    return json(view(issue), 201);
  };

  const octokit = new Octokit({ baseUrl: "http://github.test", request: { fetch: handle } });

  const repositoryOf = (fullName: string): Repository => {
    const [owner = "", name = ""] = fullName.split("/");
    return {
      fullName,
      owner,
      name,
      defaultBranch: "main",
      cloneUrl: "",
      appId: 1,
      appSlug,
      octokit,
      token: () => Effect.succeed(""),
      readToken: () => Effect.succeed(""),
    };
  };

  return {
    requests,
    repositoryOf,
    state,
    goneIssues,
    failedAdds,
    refusedAdds,
    failedCloses,
    key: issueKey,
    has: (repository: string, number: number) => issues.has(issueKey(repository, number)),
    issue: found,
    all: () => [...issues.values()],
    add,
    label: (repository: string, number: number, name: string) => {
      found(repository, number).labels.push(name);
    },
    close: (repository: string, number: number) => {
      close(found(repository, number), "completed");
    },
    // addSubIssue links the issue below the parent, also when the issue is in another repository.
    addSubIssue: (parent: FakeIssue, child: FakeIssue) => {
      link(parent, child);
    },
    subIssueNumbers: (repository: string, number: number) =>
      found(repository, number)
        .subIssues.flatMap((sub) => {
          const child = issues.get(sub);
          return child === undefined ? [] : [child.number];
        })
        .toSorted((a, b) => a - b),
  };
};

export type FakeSubIssues = ReturnType<typeof makeFakeSubIssues>;
