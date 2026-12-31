import { BunServices } from "@effect/platform-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { Api } from "../src/api/Api.ts";
import { LabelsHandlers } from "../src/api/LabelsHandlers.ts";
import { QueryErrorsLayer } from "../src/api/UsageHandlers.ts";
import { RequestLimitsLayer } from "../src/api/VoiceHandlers.ts";
import { GitHub, type Repository, UnknownRepository } from "../src/GitHub.ts";
import { Labels, mobiusLabels } from "../src/Labels.ts";

const shop = "owner/shop";

interface FakeLabel {
  readonly name: string;
  color: string;
  description: string;
}

const CreateLabelBody = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    color: Schema.String,
    description: Schema.optional(Schema.String),
  }),
);

const UpdateLabelBody = Schema.fromJsonString(
  Schema.Struct({
    color: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
  }),
);

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeFakeGitHub = () => {
  const labels = new Map<string, FakeLabel>();
  const patches: Array<string> = [];

  const setLabel = (name: string, color: string, description: string) => {
    labels.set(name, { name, color, description });
  };

  const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
    const address = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    if (address.pathname === "/repos/owner/shop/labels" && method === "GET") {
      const page = Number(address.searchParams.get("page") ?? "1");
      const perPage = Number(address.searchParams.get("per_page") ?? "100");
      const all = [...labels.values()];
      const start = (page - 1) * perPage;
      return jsonResponse(all.slice(start, start + perPage));
    }
    if (address.pathname === "/repos/owner/shop/labels" && method === "POST") {
      const body = Schema.decodeSync(CreateLabelBody)(String(init?.body ?? "{}"));
      labels.set(body.name, {
        name: body.name,
        color: body.color,
        description: body.description ?? "",
      });
      return jsonResponse(
        { name: body.name, color: body.color, description: body.description ?? "" },
        201,
      );
    }
    const patchPrefix = "/repos/owner/shop/labels/";
    if (address.pathname.startsWith(patchPrefix) && method === "PATCH") {
      const target = decodeURIComponent(address.pathname.slice(patchPrefix.length));
      const existing = labels.get(target);
      if (existing === undefined) {
        return jsonResponse({ message: "Not Found" }, 404);
      }
      const body = Schema.decodeSync(UpdateLabelBody)(String(init?.body ?? "{}"));
      patches.push(target);
      if (body.color !== undefined) {
        existing.color = body.color;
      }
      if (body.description !== undefined) {
        existing.description = body.description;
      }
      return jsonResponse(existing);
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

  const serviceLayer = Labels.layer.pipe(
    Layer.provide(
      Layer.mock(GitHub)({
        repository: (fullName) =>
          fullName === shop
            ? Effect.succeed(repository)
            : Effect.fail(new UnknownRepository({ fullName })),
      }),
    ),
  );

  const apiLayer = Layer.mergeAll(
    LabelsHandlers,
    QueryErrorsLayer,
    RequestLimitsLayer,
    HttpServer.layerServices,
  ).pipe(Layer.provideMerge(serviceLayer), Layer.provide(BunServices.layer));

  return {
    labels,
    patches,
    setLabel,
    apiLayer,
  };
};

const labelsClient = HttpApiTest.groups(Api, ["labels"]);

describe("Labels", () => {
  it.effect("check gives missing, present, wrong-color and wrong-case in order", () => {
    const fake = makeFakeGitHub();
    fake.setLabel("mobius:ready", "0e8a16", "Ready");
    fake.setLabel("mobius:working", "ededed", "Custom description");
    fake.setLabel("Mobius:Autopilot", "1d76db", "Autopilot");
    return Effect.gen(function* () {
      const labels = yield* Labels;
      const client = yield* labelsClient;

      const listed = yield* client.labels.list();
      assert.deepStrictEqual(listed.labels, mobiusLabels);

      const { checks } = yield* client.labels.check({ payload: { repository: shop } });
      const status = new Map(checks.map((item) => [item.label.name, item]));
      assert.strictEqual(checks.length, mobiusLabels.length);
      assert.strictEqual(status.get("mobius:ready")?.status, "present");
      assert.strictEqual(status.get("mobius:ready")?.fixable, false);
      assert.strictEqual(status.get("mobius:working")?.status, "wrong-color");
      assert.strictEqual(status.get("mobius:working")?.found, "ededed");
      assert.strictEqual(status.get("mobius:working")?.fixable, true);
      assert.strictEqual(status.get("mobius:autopilot")?.status, "wrong-case");
      assert.strictEqual(status.get("mobius:autopilot")?.found, "Mobius:Autopilot");
      assert.strictEqual(status.get("mobius:autopilot")?.fixable, false);
      assert.strictEqual(status.get("mobius:workstream")?.status, "missing");
      assert.strictEqual(status.get("mobius:workstream")?.fixable, true);

      const unknown = yield* labels.check("other/repo").pipe(Effect.flip);
      assert.strictEqual(unknown._tag, "UnknownRepository");
    }).pipe(Effect.provide(fake.apiLayer));
  });

  it.effect(
    "fix creates missing labels and sets fixed colors while keeping custom descriptions",
    () => {
      const fake = makeFakeGitHub();
      fake.setLabel("mobius:ready", "0e8a16", "Ready");
      fake.setLabel("mobius:working", "ededed", "Custom description");
      fake.setLabel("other", "aaaaaa", "Other");
      return Effect.gen(function* () {
        const client = yield* labelsClient;

        yield* client.labels.fix({ payload: { repository: shop } });

        assert.deepStrictEqual(fake.patches, ["mobius:working"]);
        assert.deepStrictEqual(fake.labels.get("mobius:working"), {
          name: "mobius:working",
          color: "FBCA04",
          description: "Custom description",
        });
        for (const want of mobiusLabels) {
          const stored = fake.labels.get(want.name);
          assert.isDefined(stored);
          if (want.name === "mobius:working") {
            assert.strictEqual(stored?.color, "FBCA04");
          } else if (want.name === "mobius:ready") {
            assert.strictEqual(stored?.color, "0e8a16");
          } else {
            assert.deepStrictEqual(stored, want);
          }
        }
      }).pipe(Effect.provide(fake.apiLayer));
    },
  );

  it.effect("fix skips a label with a name in a different case", () => {
    const fake = makeFakeGitHub();
    fake.setLabel("Mobius:Ready", "0e8a16", "Ready");
    fake.setLabel("MOBIUS:WORKING", "ededed", "Custom description");
    return Effect.gen(function* () {
      const labels = yield* Labels;

      yield* labels.fix(shop);

      assert.deepStrictEqual(fake.patches, []);
      assert.isDefined(fake.labels.get("Mobius:Ready"));
      assert.isDefined(fake.labels.get("MOBIUS:WORKING"));
      assert.isUndefined(fake.labels.get("mobius:ready"));
      assert.isUndefined(fake.labels.get("mobius:working"));
    }).pipe(Effect.provide(fake.apiLayer));
  });
});
