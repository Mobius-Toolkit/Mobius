import { Config, Context, Effect, Layer, Schema } from "effect";

const StringList = Schema.fromJsonString(Schema.Array(Schema.String));

const listConfig = (name: string) =>
  Config.schema(StringList, name).pipe(Config.withDefault<ReadonlyArray<string>>([]));

export class Trust extends Context.Service<
  Trust,
  {
    // trustedAuthor tells if login is the bot of the Mobius App appSlug, a trusted user or a trusted bot.
    readonly trustedAuthor: (appSlug: string, login: string) => boolean;
    // trustedUser tells if login is a trusted user of the config. It is false for a bot and for the Mobius App.
    readonly trustedUser: (login: string) => boolean;
    // trustedAuthors gives the logins that trustedAuthor accepts.
    readonly trustedAuthors: (
      appSlug: string,
      logins: ReadonlyArray<string>,
    ) => ReadonlyArray<string>;
  }
>()("mobius/server/Trust") {
  static readonly layer = Layer.effect(
    Trust,
    Effect.gen(function* () {
      const users = yield* listConfig("MOBIUS_TRUSTED_USERS");
      const bots = yield* listConfig("MOBIUS_TRUSTED_BOTS");
      // GitHub compares logins with no regard to letter case.
      const trustedLogins = new Set(users.map((login) => login.toLowerCase()));
      const configured = new Set([...users, ...bots].map((login) => login.toLowerCase()));

      const trustedAuthor = (appSlug: string, login: string) => {
        const lower = login.toLowerCase();
        return lower === `${appSlug.toLowerCase()}[bot]` || configured.has(lower);
      };

      const trustedUser = (login: string) => trustedLogins.has(login.toLowerCase());

      const trustedAuthors = (appSlug: string, logins: ReadonlyArray<string>) =>
        logins.filter((login) => trustedAuthor(appSlug, login));

      return Trust.of({ trustedAuthor, trustedUser, trustedAuthors });
    }),
  );
}
