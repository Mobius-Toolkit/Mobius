import { Context, Effect, Layer, Option } from "effect";
import {
  ApprovalCommitsFailed,
  type ApprovedHeadAnswer,
  type ApprovedHeadRequest,
} from "./api/ApprovalCommits.ts";
import { Git } from "./Git.ts";
import {
  commitFiles,
  compare,
  GitHub,
  pullRequestFiles,
  refusedByGitHub,
  type Repository,
  statusOf,
} from "./GitHub.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";

const maxBroughtInLines = 30;

const short = (sha: string) => sha.slice(0, 8);

interface Commit {
  readonly sha: string;
  readonly parents: ReadonlyArray<{ readonly sha: string }>;
  readonly commit: { readonly message: string };
}

// A link is a commit of the first-parent chain from the approved head to the head. Brought holds the commits of the
// compare that only this commit adds to the history.
interface Link {
  readonly commit: Commit;
  merge: boolean;
  readonly brought: Array<Commit>;
}

const subject = (commit: Commit) => commit.commit.message.split("\n")[0] ?? "";

const fileNames = (files: ReadonlyArray<string>) =>
  files.length === 0 ? "none" : files.join(", ");

export class ApprovalCommits extends Context.Service<
  ApprovalCommits,
  {
    // approvedHead gives the lines that follow the first line of the event ready_for_approval when the Lead approved an
    // earlier head of the pull request. Again tells that Mobius can approve the head again: only clean merges of the
    // default branch came after the approved head, the changed lines of the pull request are the same, and the task
    // has the report of the Lead. A 4xx answer of GitHub gives a line about it, and any other error fails.
    readonly approvedHead: (
      request: typeof ApprovedHeadRequest.Type,
    ) => Effect.Effect<typeof ApprovedHeadAnswer.Type, ApprovalCommitsFailed>;
  }
>()("mobius/server/ApprovalCommits") {
  static readonly layer = Layer.effect(
    ApprovalCommits,
    Effect.gen(function* () {
      const github = yield* GitHub;
      const git = yield* Git;
      const files = yield* RepositoryFiles;

      // differences gives the reasons why the change of the pull request can differ from the change at the approved
      // head, and a line for each clean merge that brought in a change of a file of the pull request. Again tells that
      // each commit of the chain is a merge of the default branch with no hand change, that the changed files are the
      // same, and that the changed lines of the pull request are the same. The bare clone must have the commits of the
      // chain and the default branch.
      const differences = Effect.fn("ApprovalCommits.differences")(function* (
        repository: Repository,
        pullRequest: number,
        head: string,
        approved: string,
        chain: ReadonlyArray<Link>,
      ) {
        const branch = repository.defaultBranch;
        const name = repository.fullName;
        const reasons: Array<string> = [];
        let again = true;
        let lines: { readonly same: boolean } | undefined;
        for (const link of chain) {
          if (!link.merge) {
            reasons.push(`${short(link.commit.sha)} is not a merge of ${branch}`);
            again = false;
          }
        }
        const oldComparison = yield* compare(repository, branch, approved);
        const oldFiles = oldComparison.files.map((file) => file.filename);
        const changed = yield* pullRequestFiles(repository, pullRequest);
        const added = changed.filter((file) => !oldFiles.includes(file));
        const removed = oldFiles.filter((file) => !changed.includes(file));
        if (added.length > 0 || removed.length > 0) {
          reasons.push(
            `the changed files differ: added ${fileNames(added)}, removed ${fileNames(removed)}`,
          );
          again = false;
        }
        for (const link of chain) {
          const [first, second] = link.commit.parents;
          if (first === undefined || second === undefined) {
            continue;
          }
          const shared: Array<string> = [];
          for (const commit of link.brought) {
            for (const file of yield* commitFiles(repository, commit.sha)) {
              if (changed.includes(file) && !shared.includes(file)) {
                shared.push(file);
              }
            }
          }
          const sha = link.commit.sha;
          const tree = yield* git.mergeTree(name, first.sha, second.sha);
          const resolved = yield* git.diffFiles(name, tree, sha);
          if (resolved.length > 0) {
            again = false;
          }
          if (shared.length === 0 && resolved.length === 0) {
            continue;
          }
          if (resolved.length > 0) {
            reasons.push(`${short(sha)} holds a hand resolution in ${resolved.join(", ")}`);
            continue;
          }
          if (lines === undefined) {
            const oldLines = yield* git.changedLines(name, `origin/${branch}`, approved);
            const newLines = yield* git.changedLines(name, `origin/${branch}`, head);
            lines = { same: JSON.stringify(oldLines) === JSON.stringify(newLines) };
          }
          if (lines.same) {
            reasons.push(
              `${short(sha)} is a clean merge, and the changed lines of the pull request are the same`,
            );
          } else {
            again = false;
            reasons.push(
              `${short(sha)} is a clean merge, and the changed lines of the pull request differ`,
            );
          }
        }
        return { reasons, again };
      });

      // changesAfterApproval lists the commits after the approved head and tells if the change of the pull request is
      // the same as at the approved head.
      const changesAfterApproval = Effect.fn("ApprovalCommits.changesAfterApproval")(function* (
        repository: Repository,
        pullRequest: number,
        head: string,
        approved: string,
      ) {
        const branch = repository.defaultBranch;
        const comparison = yield* compare(repository, approved, head);
        const notInHistory = {
          text: `\nMobius or the Lead approved the head ${short(approved)} before. It is not in the history of the head, so the change can differ.`,
          again: false,
        };
        if (comparison.status !== "ahead") {
          return notInHistory;
        }
        const commits = new Map(comparison.commits.map((commit) => [commit.sha, commit]));
        const chain: Array<Link> = [];
        for (let sha = head; sha !== approved;) {
          const commit = commits.get(sha);
          const [parent] = commit?.parents ?? [];
          if (commit === undefined || parent === undefined) {
            return notInHistory;
          }
          chain.push({ commit, merge: false, brought: [] });
          sha = parent.sha;
        }
        chain.reverse();
        const listed = new Set(chain.map((link) => link.commit.sha));
        for (const link of chain) {
          const [, second] = link.commit.parents;
          if (link.commit.parents.length === 2 && second !== undefined) {
            const comparedSecond = yield* compare(repository, branch, second.sha);
            link.merge =
              comparedSecond.status === "behind" || comparedSecond.status === "identical";
          }
          const pending = link.commit.parents.slice(1).map((parent) => parent.sha);
          for (let sha = pending.pop(); sha !== undefined; sha = pending.pop()) {
            const commit = commits.get(sha);
            if (commit === undefined || listed.has(sha)) {
              continue;
            }
            listed.add(sha);
            link.brought.push(commit);
            pending.push(...commit.parents.map((parent) => parent.sha));
          }
        }
        let text = `\nMobius or the Lead approved the head ${short(approved)} before. Commits after it:`;
        for (const link of chain) {
          const mark = link.merge ? ` (merge of ${branch})` : "";
          text += `\n- ${short(link.commit.sha)} ${subject(link.commit)}${mark}`;
        }
        const brought = comparison.commits.filter(
          (commit) => !chain.some((link) => link.commit.sha === commit.sha),
        );
        if (brought.length > 0) {
          text += `\nCommits of ${branch} that these merges brought in:`;
        }
        for (const [index, commit] of brought.entries()) {
          if (index === maxBroughtInLines) {
            text += `\n… and ${brought.length - index} more.`;
            break;
          }
          text += `\n- ${short(commit.sha)} ${subject(commit)}`;
        }
        const { reasons, again } = yield* differences(
          repository,
          pullRequest,
          head,
          approved,
          chain,
        );
        if (reasons.length === 0) {
          text += `\nThe change of the pull request is the same as at the approved head: only merges of ${branch} came after it.`;
          return { text, again };
        }
        text += again
          ? "\nThe change of the pull request is the same as at the approved head:"
          : "\nThe change of the pull request can differ from the approved head:";
        for (const reason of reasons) {
          text += `\n- ${reason}`;
        }
        return { text, again };
      });

      const approvedHead = Effect.fn("ApprovalCommits.approvedHead")(
        function* (request: typeof ApprovedHeadRequest.Type) {
          const approved = request.approvedHead;
          if (approved === "" || approved === request.head) {
            return { text: "", again: false };
          }
          const repository = yield* github.repository(request.repository);
          yield* files.fetch({ repository: request.repository });
          const changes = yield* changesAfterApproval(
            repository,
            request.pullRequest,
            request.head,
            approved,
          ).pipe(
            Effect.catchTag("GitHubError", (error) =>
              refusedByGitHub(error)
                ? Effect.succeed({
                    text: `\nMobius could not compare the approved head ${short(approved)} with the head: ${Option.getOrElse(statusOf(error), () => 0)}.`,
                    again: false,
                  })
                : Effect.fail(error),
            ),
          );
          return { text: changes.text, again: changes.again && request.hasReport };
        },
        Effect.mapError((cause) => new ApprovalCommitsFailed({ error: String(cause) })),
      );

      return ApprovalCommits.of({ approvedHead });
    }),
  );
}
