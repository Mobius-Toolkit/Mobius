import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { closingIssues, commitMessages, GitHub } from "./GitHub.ts";
import { GoSkills } from "./GoSkills.ts";
import { Memory } from "./Memory.ts";

const pullRequestSuffix = / \(#(\d+)\)$/;

const Sent = Schema.Struct({ organization: Schema.String, tag: Schema.String });

const logged = (message: string) => (error: unknown) =>
  Effect.logWarning(message).pipe(Effect.annotateLogs({ error: String(error) }));

export class Changelog extends Context.Service<
  Changelog,
  {
    // send gives the Coordinator chat of each organization the changelog from the release that ran before to release,
    // one time for each organization and release. A local build (an empty release) and the first start with a kept
    // release send nothing. The poll calls it only after a read of the repositories of all Apps, because an App whose
    // read failed at the start gives no organization. A failure ends the step, and the next poll runs it again.
    readonly send: (release: string) => Effect.Effect<void>;
  }
>()("mobius/server/Changelog") {
  static readonly layer = Layer.effect(
    Changelog,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoSkills;
      const memory = yield* Memory;

      const getLastRelease = SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: Schema.Struct({ tag: Schema.String }),
        execute: () => sql`SELECT tag FROM last_release WHERE id = 1`,
      });

      const setLastRelease = SqlSchema.void({
        Request: Schema.String,
        execute: (tag) => sql`
          INSERT INTO last_release (id, tag) VALUES (1, ${tag})
          ON CONFLICT (id) DO UPDATE SET tag = excluded.tag`,
      });

      const wasSent = SqlSchema.findOne({
        Request: Sent,
        Result: Schema.Struct({ sent: Schema.BooleanFromBit }),
        execute: ({ organization, tag }) => sql`
          SELECT EXISTS (SELECT 1 FROM release_changelogs WHERE organization = ${organization} AND tag = ${tag}) AS sent`,
      });

      const addSent = SqlSchema.void({
        Request: Schema.Struct({ ...Sent.fields, sentAt: Schema.String }),
        execute: ({ organization, tag, sentAt }) => sql`
          INSERT INTO release_changelogs (organization, tag, sent_at) VALUES (${organization}, ${tag}, ${sentAt})`,
      });

      // lines gives the line of each commit after the release last up to release, the oldest first, and the number of
      // pull requests of the lines.
      const changelogLines = Effect.fn("Changelog.lines")(function* (
        last: string,
        release: string,
      ) {
        const [repository] = yield* github.repositories();
        if (repository === undefined) {
          return { lines: [], pullRequests: 0 };
        }
        const messages = yield* commitMessages(repository, last, release);
        const subjects = messages.map((message) => message.split("\n")[0] ?? "");
        const numbers = subjects.flatMap((subject) => {
          const match = pullRequestSuffix.exec(subject);
          return match?.[1] === undefined ? [] : [Number(match[1])];
        });
        const closing =
          numbers.length > 0
            ? yield* closingIssues(repository, numbers)
            : new Map<number, ReadonlyArray<number>>();
        const described = subjects.map((subject) => {
          const match = pullRequestSuffix.exec(subject);
          if (match?.[1] === undefined) {
            return `- ${subject}`;
          }
          const number = Number(match[1]);
          const line = `- #${number} ${subject.slice(0, subject.length - match[0].length)}`;
          const issues = closing.get(number) ?? [];
          return issues.length > 0
            ? `${line} (closes ${issues.map((issue) => `#${issue}`).join(", ")})`
            : line;
        });
        return { lines: described, pullRequests: numbers.length };
      });

      // sendTo posts the changelog to the Coordinator chat of organization, unless the chat got it. It tells if the
      // changelog is in the chat.
      const sendTo = Effect.fn("Changelog.sendTo")(
        function* (
          organization: string,
          release: string,
          last: string,
          pullRequests: number,
          lines: ReadonlyArray<string>,
        ) {
          if ((yield* wasSent({ organization, tag: release })).sent) {
            return true;
          }
          let text = `Changelog from ${last} to ${release}\n\n${pullRequests} pull requests.\n\n${lines.join("\n")}\n`;
          const names = (yield* github.repositories())
            .filter((repository) => repository.owner === organization)
            .map((repository) => repository.fullName)
            .toSorted();
          const paths = names.length === 0 ? [] : yield* memory.paths(names);
          if (paths.length > 0) {
            text += `\nMemory files:\n- ${paths.join("\n- ")}\n`;
          }
          yield* go.postChangelog(organization, text);
          yield* addSent({
            organization,
            tag: release,
            sentAt: DateTime.formatIso(yield* DateTime.now),
          });
          return true;
        },
        (effect) =>
          effect.pipe(
            Effect.catch((error) =>
              logged("The changelog was not sent")(error).pipe(Effect.as(false)),
            ),
          ),
      );

      const send = Effect.fn("Changelog.send")(
        function* (release: string) {
          const repositories = yield* github.repositories();
          if (release === "" || repositories.length === 0) {
            return;
          }
          const last = yield* getLastRelease();
          if (Option.isNone(last)) {
            yield* setLastRelease(release);
            return;
          }
          if (last.value.tag === release) {
            return;
          }
          const read = yield* changelogLines(last.value.tag, release);
          if (read.lines.length > 0) {
            const organizations = [
              ...new Set(repositories.map((repository) => repository.owner)),
            ].toSorted();
            for (const organization of organizations) {
              if (
                !(yield* sendTo(
                  organization,
                  release,
                  last.value.tag,
                  read.pullRequests,
                  read.lines,
                ))
              ) {
                return;
              }
            }
          }
          yield* setLastRelease(release);
        },
        (effect) => effect.pipe(Effect.catch(logged("The changelog step failed"))),
      );

      return Changelog.of({ send });
    }),
  );
}
