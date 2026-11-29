import { Effect } from "effect";
import { beforeEach, describe, expect, it, mock } from "bun:test";
import * as api from "@/api/api.gen";

const mocks = {
  setRole: mock(),
  resetRole: mock(),
  addImplementerBinding: mock(),
  setImplementerBinding: mock(),
  removeImplementerBinding: mock(),
  showRecord: mock(),
};

mock.module("@/api/api.gen", () => ({
  ...api,
  setRole: mocks.setRole,
  resetRole: mocks.resetRole,
  addImplementerBinding: mocks.addImplementerBinding,
  setImplementerBinding: mocks.setImplementerBinding,
  removeImplementerBinding: mocks.removeImplementerBinding,
}));
mock.module("@/lib/notice", () => ({ showRecord: mocks.showRecord }));

const { AddBinding, RemoveBinding, ResetRole, SaveRole, SetBinding } = await import("./commands");

const binding = { harness: "claude-code", model: "opus", effort: "medium", context: 0, max: 1 };
const role = {
  ...binding,
  role: "implementer",
  moreBindings: [],
  ui: { harness: true, model: true, effort: true, context: false, max: false },
};
const succeeded = { status: 200, data: { data: role, record: "You changed the Role." } };
const refused = { status: 422, data: { error: "The Role is not valid." } };

const run = (command: { effect: Effect.Effect<unknown> }) => Effect.runPromise(command.effect);

const commands = [
  ["SaveRole", () => SaveRole({ role: "implementer", ...binding }), mocks.setRole],
  ["ResetRole", () => ResetRole({ role: "implementer" }), mocks.resetRole],
  ["AddBinding", () => AddBinding(binding), mocks.addImplementerBinding],
  ["SetBinding", () => SetBinding({ id: 3, ...binding }), mocks.setImplementerBinding],
  ["RemoveBinding", () => RemoveBinding({ id: 3 }), mocks.removeImplementerBinding],
] as const;

beforeEach(() => {
  mock.clearAllMocks();
});

describe("the notice of a Role change", () => {
  for (const [name, command, call] of commands) {
    it(`shows the Record text of ${name} that succeeded`, async () => {
      call.mockResolvedValue(succeeded);

      await run(command());

      expect(mocks.showRecord).toHaveBeenCalledWith("You changed the Role.");
    });

    it(`shows no notice for ${name} that the server refuses`, async () => {
      call.mockResolvedValue(refused);

      await run(command());

      expect(mocks.showRecord).not.toHaveBeenCalled();
    });
  }
});
