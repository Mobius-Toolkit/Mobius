import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { stubGlobal, unstubAllGlobals } from "@/testing/globals";

const mocks = { showRecord: mock() };

mock.module("@/lib/notice", () => ({ showRecord: mocks.showRecord }));

const { AddBinding, RemoveBinding, ResetRole, SaveRole, SetBinding } = await import("./commands");

const binding = { harness: "claude-code", model: "opus", effort: "medium", context: 0, max: 1 };
const role = {
  ...binding,
  role: "implementer",
  moreBindings: [],
  ui: { harness: true, model: true, effort: true, context: false, max: false },
};

const run = (command: { effect: Effect.Effect<unknown> }) => Effect.runPromise(command.effect);

const commands = [
  [
    "SaveRole",
    () => SaveRole({ role: "implementer", ...binding }),
    "PUT",
    "/api/roles/implementer",
  ],
  ["ResetRole", () => ResetRole({ role: "implementer" }), "DELETE", "/api/roles/implementer"],
  ["AddBinding", () => AddBinding(binding), "POST", "/api/roles/implementer/bindings"],
  [
    "SetBinding",
    () => SetBinding({ id: 3, ...binding }),
    "PUT",
    "/api/roles/implementer/bindings/3",
  ],
  ["RemoveBinding", () => RemoveBinding({ id: 3 }), "DELETE", "/api/roles/implementer/bindings/3"],
] as const;

// The HTTP client keeps the first fetch that it reads, so the stub is one function and each test sets its answer.
let answer: (input: URL, init: RequestInit) => Response = () => Response.json({});

beforeAll(() => {
  stubGlobal("location", new URL("http://localhost/"));
  stubGlobal("fetch", async (input: URL, init: RequestInit) => answer(input, init));
});

beforeEach(() => {
  mock.clearAllMocks();
});

afterAll(() => {
  unstubAllGlobals();
});

describe("the notice of a Role change", () => {
  for (const [name, command, method, path] of commands) {
    it(`shows the Record text of ${name} that succeeded`, async () => {
      const requests: string[] = [];
      answer = (input, init) => {
        requests.push(`${init.method} ${input.pathname}`);
        return Response.json({ data: role, record: "You changed the Role." });
      };

      await run(command());

      expect(requests).toEqual([`${method} ${path}`]);
      expect(mocks.showRecord).toHaveBeenCalledWith("You changed the Role.");
    });

    it(`shows no notice for ${name} that the server refuses`, async () => {
      answer = () => Response.json({ error: "The Role is not valid." }, { status: 422 });

      const message = await run(command());

      expect(message).toMatchObject({ _tag: "SaveFailed", error: "The Role is not valid." });
      expect(mocks.showRecord).not.toHaveBeenCalled();
    });
  }
});
