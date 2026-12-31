import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { Api } from "../src/api/Api.ts";
import { TrustHandlers } from "../src/api/TrustHandlers.ts";
import { QueryErrorsLayer } from "../src/api/UsageHandlers.ts";
import { RequestLimitsLayer } from "../src/api/VoiceHandlers.ts";
import { Trust } from "../src/Trust.ts";

const trustClient = HttpApiTest.groups(Api, ["trust"]);

const layerWith = (users: string, bots: string) => {
  const trustLayer = Trust.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          MOBIUS_TRUSTED_USERS: users,
          MOBIUS_TRUSTED_BOTS: bots,
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    TrustHandlers,
    QueryErrorsLayer,
    RequestLimitsLayer,
    HttpServer.layerServices,
  ).pipe(Layer.provideMerge(trustLayer));
};

describe("Trust", () => {
  it.effect(
    "accepts the Mobius App bot, trusted users and trusted bots with no regard to case",
    () =>
      Effect.gen(function* () {
        const trust = yield* Trust;
        const client = yield* trustClient;

        const cases: ReadonlyArray<{ login: string; want: boolean }> = [
          { login: "mobius-app[bot]", want: true },
          { login: "Mobius-App[bot]", want: true },
          { login: "alice", want: true },
          { login: "Alice", want: true },
          { login: "dependabot[bot]", want: true },
          { login: "Dependabot[bot]", want: true },
          { login: "other-app[bot]", want: false },
          { login: "stranger", want: false },
          { login: "", want: false },
        ];

        for (const item of cases) {
          assert.strictEqual(trust.trustedAuthor("mobius-app", item.login), item.want, item.login);
        }

        const response = yield* client.trust.trustedAuthors({
          payload: {
            appSlug: "mobius-app",
            logins: cases.map((item) => item.login),
          },
        });
        assert.deepStrictEqual(
          response.trusted,
          cases.filter((item) => item.want).map((item) => item.login),
        );
      }).pipe(Effect.provide(layerWith('["Alice"]', '["dependabot[bot]"]'))),
  );

  it.effect("defaults trusted users and bots to empty lists when env vars are missing", () =>
    Effect.gen(function* () {
      const trust = yield* Trust;
      assert.isTrue(trust.trustedAuthor("mobius-app", "mobius-app[bot]"));
      assert.isFalse(trust.trustedAuthor("mobius-app", "Alice"));
      assert.isFalse(trust.trustedAuthor("mobius-app", "dependabot[bot]"));
    }).pipe(
      Effect.provide(
        Trust.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
      ),
    ),
  );
});
