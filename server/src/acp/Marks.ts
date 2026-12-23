import { Duration, Effect, Random, Schedule } from "effect";
import { FileSystem } from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// markEnv holds the mark of a session. Each process that the session starts inherits it, also a process in a new process
// group or session, and also after its parent ended. The mark is random, so a process of another session or of Mobius
// never has it.
export const markEnv = "MOBIUS_PROCESS_MARK";

// The time that a marked process has to end after SIGTERM, for example to remove its temporary directory.
const termWait = Duration.seconds(5);
const psTimeout = Duration.seconds(5);

export const newMark = Effect.gen(function* () {
  const high = yield* Random.nextIntBetween(0, 2 ** 31);
  const low = yield* Random.nextIntBetween(0, 2 ** 31);
  const more = yield* Random.nextIntBetween(0, 2 ** 31);
  const last = yield* Random.nextIntBetween(0, 2 ** 31);
  return [high, low, more, last].map((part) => part.toString(16).padStart(8, "0")).join("");
});

// markedProcesses gives the pids of the processes with the mark in their environment. ps -E writes the environment
// after the command.
const markedProcesses = Effect.fn("Marks.markedProcesses")(function* (mark: string) {
  if (process.platform === "linux") {
    return yield* linuxProcesses(mark);
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner
    .string(ChildProcess.make("ps", ["-Eww", "-A", "-o", "pid=,command="]))
    .pipe(Effect.timeout(psTimeout));
  const pids: number[] = [];
  for (const line of output.split("\n")) {
    const [pid = "", command = ""] = line.trim().split(/ (.*)/s);
    if (command.includes(` ${markEnv}=${mark}`) && Number.isInteger(Number(pid))) {
      pids.push(Number(pid));
    }
  }
  return pids;
});

const linuxProcesses = Effect.fn("Marks.linuxProcesses")(function* (mark: string) {
  const fs = yield* FileSystem;
  const entry = `${markEnv}=${mark}`;
  const names = yield* fs.readDirectory("/proc");
  const pids: number[] = [];
  for (const name of names.filter((candidate) => /^[0-9]+$/.test(candidate))) {
    // A process of another user, or one that ended, has no readable environment.
    const environ = yield* fs.readFileString(`/proc/${name}/environ`).pipe(Effect.option);
    if (environ._tag === "Some" && environ.value.split("\0").includes(entry)) {
      pids.push(Number(name));
    }
  }
  return pids;
});

const signalAll = Effect.fn("Marks.signalAll")(function* (
  pids: ReadonlyArray<number>,
  signal: NodeJS.Signals,
) {
  yield* Effect.forEach(
    pids,
    (pid) => Effect.try(() => process.kill(pid, signal)).pipe(Effect.ignore),
    { discard: true },
  );
});

// stopMarked stops each process with the mark in its environment. It sends SIGTERM, and SIGKILL to each process that is
// still there after termWait. On macOS, ps does not show the environment of a system program, so such a program stays.
export const stopMarked = Effect.fn("Marks.stopMarked")(
  function* (mark: string) {
    const first = yield* markedProcesses(mark);
    yield* signalAll(first, "SIGTERM");
    const remaining = yield* markedProcesses(mark).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(Duration.millis(50)),
        while: (pids) => pids.length > 0,
      }),
      Effect.timeoutOption(termWait),
    );
    if (remaining._tag === "None") {
      yield* signalAll(yield* markedProcesses(mark), "SIGKILL");
    }
  },
  (effect) => Effect.ignore(effect),
);
