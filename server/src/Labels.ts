import { Context, Effect, Layer } from "effect";
import type { DatabaseError } from "./api/DatabaseError.ts";
import type { LabelCheck, MobiusLabel } from "./api/Labels.ts";
import {
  createLabel,
  GitHub,
  type GitHubError,
  listLabels,
  type UnknownRepository,
  updateLabel,
} from "./GitHub.ts";

export const mobiusLabels: ReadonlyArray<typeof MobiusLabel.Type> = [
  {
    name: "mobius:workstream",
    color: "5319E7",
    description: "Mobius Workstream: a parent issue for a group of tasks",
  },
  {
    name: "mobius:autopilot",
    color: "1D76DB",
    description: "Mobius dispatches the ready tasks of this Workstream",
  },
  {
    name: "mobius:auto-merge",
    color: "1D76DB",
    description: "Mobius merges each pull request of this Workstream after the Lead approves it",
  },
  {
    name: "mobius:triage",
    color: "FEF2C0",
    description: "The Owner must accept this task before Mobius can start it",
  },
  {
    name: "mobius:ready",
    color: "0E8A16",
    description: "Mobius can dispatch this task",
  },
  {
    name: "mobius:working",
    color: "FBCA04",
    description: "A Mobius agent works on this task",
  },
  {
    name: "mobius:needs-human",
    color: "D93F0B",
    description: "The task stopped and needs a human",
  },
  {
    name: "mobius:question",
    color: "C5A3F5",
    description: "Mobius waits for an answer from a human",
  },
  {
    name: "mobius:review",
    color: "006B75",
    description: "The pull request waits for a human review",
  },
  {
    name: "mobius:evergreen",
    color: "0052CC",
    description: "Mobius Workstream with no end: it is not complete when it has no open task",
  },
  {
    name: "mobius:maintenance",
    color: "BFDADC",
    description: "Mobius evergreen Workstream that gets the task issues of the Curator",
  },
  {
    name: "mobius:skills",
    color: "C2E0C6",
    description: "Mobius evergreen Workstream that gets the proposals for the skill repository",
  },
  {
    name: "mobius:bucket",
    color: "EDEDED",
    description: "Mobius bucket: an issue that holds sub-issues of a Workstream",
  },
];

type LabelsError = DatabaseError | GitHubError | UnknownRepository;

export class Labels extends Context.Service<
  Labels,
  {
    readonly list: () => ReadonlyArray<typeof MobiusLabel.Type>;
    // check gives the status of each Mobius label in repository, in the order of mobiusLabels.
    readonly check: (
      repository: string,
    ) => Effect.Effect<ReadonlyArray<typeof LabelCheck.Type>, LabelsError>;
    // fix creates the missing Mobius labels in repository and sets the fixed color of each Mobius label with a
    // different color. The description of an existing label stays.
    readonly fix: (repository: string) => Effect.Effect<void, LabelsError>;
  }
>()("mobius/server/Labels") {
  static readonly layer = Layer.effect(
    Labels,
    Effect.gen(function* () {
      const github = yield* GitHub;

      const check = Effect.fn("Labels.check")(function* (repositoryName: string) {
        const repo = yield* github.repository(repositoryName);
        const found = yield* listLabels(repo);
        return mobiusLabels.map((label): typeof LabelCheck.Type => {
          // GitHub compares label names with no regard to case, and gives colors in lowercase.
          const match = found.find(
            (candidate) => candidate.name.toLowerCase() === label.name.toLowerCase(),
          );
          if (match === undefined) {
            return { label, status: "missing", found: "", fixable: true };
          }
          if (match.name !== label.name) {
            return { label, status: "wrong-case", found: match.name, fixable: false };
          }
          if (match.color.toLowerCase() === label.color.toLowerCase()) {
            return { label, status: "present", found: "", fixable: false };
          }
          return { label, status: "wrong-color", found: match.color, fixable: true };
        });
      });

      const fix = Effect.fn("Labels.fix")(function* (repositoryName: string) {
        const checks = yield* check(repositoryName);
        const repo = yield* github.repository(repositoryName);
        for (const item of checks) {
          if (item.status === "missing") {
            yield* createLabel(repo, item.label);
          } else if (item.status === "wrong-color") {
            yield* updateLabel(repo, item.label.name, item.label.color);
          }
        }
      });

      return Labels.of({ list: () => mobiusLabels, check, fix });
    }),
  );
}
