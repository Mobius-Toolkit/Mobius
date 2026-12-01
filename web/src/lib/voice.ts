import { Duration, Effect, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import type { LiveText } from "server/api/voice";
import { failureOf, unreadable } from "./apiFailure";
import {
  convertingDraftKeys,
  currentDraft,
  loadDraft,
  updateDraft,
  type DraftVoice,
} from "./draft";
import { RequestFailed, request as attempt } from "./effects";
import workletUrl from "./recorder-worklet.ts?worker&url";

const sampleRate = 16000;
const maxRecording = 10 * 60 * 1000;
const chunkInterval = 2000;
const quickLimit = 30 * 1000;
const uploadLimit = 6 * 60 * 1000;
const conversionInterval = 2000;
const waitLimit = 16 * 60 * 1000;
const takenMessage = "The recording stopped because another app took the microphone.";
const backgroundMessage = "The recording stopped because the app went to the background.";
const unreachableMessage =
  "The recording did not reach the server. Check the connection and try again.";
const unconvertedMessage = "The server did not convert the recording.";
const emptyMessage = "The recording has no text.";

type Result = { text: string; error: string };

// The live text of a recording. The server keeps the samples that the chunks carry. failed is true after a request
// fails. Then the run shows no more live text, and the stop sends the full recording as one file.
type Live = {
  id: string;
  sequence: number;
  sent: number;
  pending: Promise<void>;
  busy: boolean;
  failed: boolean;
  timer?: ReturnType<typeof setInterval>;
};

type Recording = {
  key: string;
  fieldId: string;
  stream: MediaStream;
  context: AudioContext;
  chunks: Int16Array<ArrayBuffer>[];
  timer: ReturnType<typeof setTimeout>;
  live: Live;
};

// The run belongs to the page, not to a mount of useVoice. key is the draft key of the input where the run started, and
// live is its live text. notice is the message of a start that failed or of a stop that the user did not ask for. It
// belongs to the draft key of its run.
let snapshot = {
  recording: false,
  key: "",
  startedAt: 0,
  live: "",
  notice: { key: "", text: "" },
};
const listeners = new Set<() => void>();
let current: Recording | undefined;
// True from the stop of a recording until its card is in the draft.
let stopping = false;
// Each start and each cancel of a start changes run. A start of an older run does nothing.
let run = 0;
// The mounted inputs. insert puts the text of a conversion at the cursor of the field.
const inputs: { key: string; fieldId: string; insert: (text: string) => void }[] = [];
let screenLock: WakeLockSentinel | undefined;
// The draft keys that have a call that converts their card.
const converting = new Set<string>();

const publish = (patch: Partial<typeof snapshot>) => {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((listener) => listener());
};

export const subscribeVoice = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const voiceSnapshot = () => snapshot;

// WebKit grants the lock only after a recent tap while the permission state is prompt.
// Thus the tap on the voice button requests the lock.
const holdScreen = () => {
  navigator.wakeLock?.request("screen").then(
    (lock) => {
      if (!snapshot.recording) {
        void lock.release();
        return;
      }
      const old = screenLock;
      screenLock = lock;
      void old?.release();
      lock.addEventListener("release", () => {
        if (screenLock === lock && document.visibilityState === "visible") {
          holdScreen();
        }
      });
    },
    () => {},
  );
};

const releaseScreen = () => {
  const lock = screenLock;
  screenLock = undefined;
  void lock?.release();
};

const stopMedia = (stream: MediaStream | undefined, context: AudioContext) => {
  stream?.getTracks().forEach((track) => track.stop());
  return context.close();
};

const asDomException = Schema.decodeUnknownOption(Schema.instanceOf(DOMException));

const startError = (error: Option.Option<DOMException>) => {
  const name = Option.match(error, { onNone: () => "", onSome: (exception) => exception.name });
  if (name === "NotAllowedError") {
    return "The browser blocks the microphone. Allow the microphone in the browser settings.";
  }
  if (name === "NotFoundError") {
    return "The browser cannot find a microphone. Connect a microphone and try again.";
  }
  return "The voice input did not start.";
};

const wav = (chunks: Int16Array<ArrayBuffer>[]) => {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const header = new DataView(new ArrayBuffer(44));
  const text = (offset: number, value: string) =>
    [...value].forEach((letter, i) => header.setUint8(offset + i, letter.charCodeAt(0)));
  text(0, "RIFF");
  header.setUint32(4, 36 + size, true);
  text(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, "data");
  header.setUint32(40, size, true);
  return new Blob([header, ...chunks], { type: "audio/wav" });
};

type Answer<T> = { status: number; data: T | undefined; error: string };

type VoiceClient = HttpApiClient.ForApi<typeof Api>["voice"];
type VoiceError = Effect.Error<ReturnType<VoiceClient[keyof VoiceClient]>>;

const statusOf = {
  BadRequest: 400,
  UnknownRecording: 404,
  ChunkOutOfOrder: 409,
  UnknownLanguage: 422,
  ConverterFailed: 502,
  ConverterUnavailable: 503,
} as const;

const refused = (error: VoiceError | { _tag: "TimeoutError" }) => {
  switch (error._tag) {
    case "TimeoutError":
      return Effect.fail(new RequestFailed({ message: "The request did not finish." }));
    case "HttpClientError":
      return failureOf(error).pipe(
        Effect.flatMap(({ status, error: text }) =>
          status === 0
            ? Effect.fail(new RequestFailed({ message: text }))
            : Effect.succeed({ status, data: undefined, error: text }),
        ),
      );
    case "SchemaError":
      return Effect.succeed({ status: 200, data: undefined, error: unreadable });
    case "DatabaseError":
      return Effect.succeed({ status: 500, data: undefined, error: "" });
    default:
      return Effect.succeed({ status: statusOf[error._tag], data: undefined, error: error.error });
  }
};

// The request fails with RequestFailed when no answer comes or it does not end within limit. A status that is not 200
// gives an Answer with no data.
const call = <A>(limit: number, execute: (voice: VoiceClient) => Effect.Effect<A, VoiceError>) =>
  HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => execute(client.voice)),
    Effect.timeout(Duration.millis(limit)),
    Effect.map((data): Answer<A> => ({ status: 200, data, error: "" })),
    Effect.catch(refused),
    Effect.provide(FetchHttpClient.layer),
  );

const bytesOf = (blob: Blob) =>
  attempt(() => blob.arrayBuffer()).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

// Gives undefined when the request fails or does not end within the limit.
const tryRequest = <T>(task: Effect.Effect<Answer<T>, RequestFailed>) =>
  Effect.runPromise(task.pipe(Effect.orElseSucceed(() => undefined)));

const failure = (answer: { status: number; error: string }) =>
  answer.error || `The server answered ${answer.status}.`;

const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

const setVoice = (key: string, change: (voice: DraftVoice) => DraftVoice) =>
  updateDraft(key, (draft) => (draft.voice ? { ...draft, voice: change(draft.voice) } : draft));

// awaitConversion asks for the conversion each conversionInterval until it ends. A request that fails does not end
// the conversion, but a 4xx answer other than 404 does. A conversion that the server lost starts again with the audio.
// The wait ends with the last failure after waitLimit.
const awaitConversion = async (key: string, id: string, audio: Blob): Promise<Result> => {
  const end = Date.now() + waitLimit;
  let last = unreachableMessage;
  while (Date.now() < end) {
    await pause(conversionInterval);
    const answer = await tryRequest(
      call(quickLimit, (voice) => voice.getConversion({ params: { id } })),
    );
    if (answer?.status === 404) {
      return convert(key, audio);
    }
    if (answer && answer.status >= 400 && answer.status < 500) {
      return { text: "", error: failure(answer) };
    }
    last = !answer
      ? unreachableMessage
      : answer.status === 200
        ? unconvertedMessage
        : failure(answer);
    const conversion = answer?.data?.data;
    if (conversion?.state === "done") {
      return { text: conversion.text.trim(), error: "" };
    }
    if (conversion?.state === "failed") {
      return { text: "", error: conversion.error };
    }
  }
  return { text: "", error: last };
};

const convert = async (key: string, audio: Blob): Promise<Result> => {
  try {
    const answer = await tryRequest(
      bytesOf(audio).pipe(
        Effect.flatMap((payload) => call(uploadLimit, (voice) => voice.transcribe({ payload }))),
      ),
    );
    if (!answer) {
      return { text: "", error: unreachableMessage };
    }
    if (answer.data) {
      const { id } = answer.data.data;
      await setVoice(key, (voice) => ({ ...voice, conversion: id }));
      return await awaitConversion(key, id, audio);
    }
    return { text: "", error: failure(answer) };
  } catch {
    return { text: "", error: unreachableMessage };
  }
};

const runLive = (live: Live, task: Promise<void>) => {
  live.busy = true;
  live.pending = task.finally(() => {
    live.busy = false;
  });
};

const openLive = async (live: Live) => {
  const response = await tryRequest(call(quickLimit, (voice) => voice.createRecording()));
  if (response?.data) {
    live.id = response.data.data.id;
  } else {
    live.failed = true;
  }
};

const showLive = (recording: Recording, data: typeof LiveText.Type) => {
  if (current === recording) {
    publish({ live: [data.committed, data.draft].filter(Boolean).join(" ") });
  }
};

const sendNew = async (recording: Recording) => {
  const live = recording.live;
  const part = recording.chunks.slice(live.sent);
  if (part.length === 0) {
    return;
  }
  live.sent = recording.chunks.length;
  const sequence = live.sequence++;
  const response = await tryRequest(
    bytesOf(new Blob(part)).pipe(
      Effect.flatMap((payload) =>
        call(quickLimit, (voice) =>
          voice.sendChunk({ params: { id: live.id }, query: { sequence }, payload }),
        ),
      ),
    ),
  );
  if (!response?.data) {
    live.failed = true;
  } else {
    showLive(recording, response.data.data);
  }
};

const tick = (recording: Recording) => {
  if (!recording.live.busy && !recording.live.failed) {
    runLive(recording.live, sendNew(recording));
  }
};

// finishLive sends the last samples and gives the id of the conversion of the full recording. It gives nothing when
// the live text failed or the request failed, and then the conversion of the card sends the full recording as one file.
const finishLive = async (recording: Recording) => {
  const live = recording.live;
  await live.pending;
  if (!live.failed) {
    await sendNew(recording);
  }
  if (live.failed) {
    return undefined;
  }
  const answer = await tryRequest(
    call(quickLimit, (voice) => voice.finishRecording({ params: { id: live.id } })),
  );
  if (!answer?.data) {
    return undefined;
  }
  return answer.data.data.id;
};

// Gives the text with voiceText at the selection from start to end, and the cursor after voiceText. A space separates
// voiceText from a word next to it.
export const insertVoiceText = (
  text: string,
  voiceText: string,
  start = text.length,
  end = start,
) => {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead = before === "" || /\s$/.test(before) ? before : `${before} `;
  const trail = after === "" || /^\s/.test(after) ? after : ` ${after}`;
  return { text: lead + voiceText + trail, cursor: lead.length + voiceText.length };
};

export const settle = async (key: string, result: Result, fieldId: string) => {
  if (currentDraft(key)?.voice?.state !== "converting") {
    return;
  }
  const error = result.error || (result.text ? "" : emptyMessage);
  if (error) {
    await setVoice(key, (voice) => ({ ...voice, state: "failed", conversion: "", error }));
    return;
  }
  const ready = (voice: DraftVoice): DraftVoice => ({
    ...voice,
    state: "ready",
    audio: null,
    conversion: "",
    error: "",
    text: result.text,
  });
  const input =
    inputs.find(
      (other) => other.key === key && other.fieldId === fieldId && document.getElementById(fieldId),
    ) ?? inputs.findLast((other) => other.key === key);
  if (input) {
    input.insert(result.text);
    await setVoice(key, ready);
  } else {
    await updateDraft(key, (draft) => ({
      ...draft,
      text: insertVoiceText(draft.text, result.text).text,
      voice: draft.voice && ready(draft.voice),
    }));
  }
};

// convertCard converts the card of the draft when it is in the state converting. With no conversion on the server, it
// sends the audio.
const convertCard = async (key: string, fieldId: string) => {
  if (converting.has(key)) {
    return;
  }
  converting.add(key);
  const { voice } = await loadDraft(key);
  const result =
    voice?.state === "converting" && voice.audio
      ? await (voice.conversion
          ? awaitConversion(key, voice.conversion, voice.audio)
          : convert(key, voice.audio))
      : undefined;
  converting.delete(key);
  if (result) {
    await settle(key, result, fieldId);
  }
};

const finish = async (notice: string) => {
  const recording = current;
  if (!recording) {
    return;
  }
  const { key, fieldId } = recording;
  current = undefined;
  stopping = true;
  clearTimeout(recording.timer);
  clearInterval(recording.live.timer);
  releaseScreen();
  await Promise.all([stopMedia(recording.stream, recording.context), loadDraft(key)]);
  const audio = wav(recording.chunks);
  const samples = recording.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const stored = updateDraft(key, (draft) => ({
    ...draft,
    voice: {
      state: "converting",
      audio,
      conversion: "",
      error: "",
      seconds: Math.round(samples / sampleRate),
      text: "",
    },
  }));
  stopping = false;
  publish({ recording: false, notice: notice ? { key, text: notice } : snapshot.notice });
  await stored;
  const conversion = await finishLive(recording);
  if (conversion) {
    await setVoice(key, (voice) => ({ ...voice, conversion }));
  }
  void convertCard(key, fieldId);
};

export const resend = async (key: string, fieldId: string) => {
  await setVoice(key, (voice) =>
    voice.state === "failed" ? { ...voice, state: "converting", conversion: "", error: "" } : voice,
  );
  void convertCard(key, fieldId);
};

void convertingDraftKeys().then((keys) => keys.forEach((key) => void convertCard(key, "")));

const start = async (key: string, fieldId: string) => {
  const token = ++run;
  const context = new AudioContext();
  void context.resume();
  publish({
    recording: true,
    key,
    startedAt: Date.now(),
    live: "",
    notice: { key: "", text: "" },
  });
  holdScreen();
  let stream: MediaStream | undefined;
  const chunks: Int16Array<ArrayBuffer>[] = [];
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "recorder");
    node.port.addEventListener("message", (event: MessageEvent<Int16Array<ArrayBuffer>>) =>
      chunks.push(event.data),
    );
    node.port.start();
    context.createMediaStreamSource(stream).connect(node);
  } catch (err) {
    void stopMedia(stream, context);
    if (token === run) {
      releaseScreen();
      publish({ recording: false, notice: { key, text: startError(asDomException(err)) } });
    }
    return;
  }
  if (token !== run) {
    void stopMedia(stream, context);
    return;
  }
  const recording: Recording = {
    key,
    fieldId,
    stream,
    context,
    chunks,
    timer: setTimeout(() => void finish(""), maxRecording),
    live: {
      id: "",
      sequence: 0,
      sent: 0,
      pending: Promise.resolve(),
      busy: false,
      failed: false,
    },
  };
  current = recording;
  runLive(recording.live, openLive(recording.live));
  recording.live.timer = setInterval(() => tick(recording), chunkInterval);
  const track = stream.getAudioTracks()[0];
  for (const type of ["mute", "ended"]) {
    track.addEventListener(type, () => {
      if (current === recording) {
        void finish(takenMessage);
      }
    });
  }
  if (document.visibilityState === "hidden") {
    void finish(backgroundMessage);
  } else if (track.muted || track.readyState === "ended") {
    void finish(takenMessage);
  }
};

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void finish(backgroundMessage);
    }
  });
}

const cancelStart = () => {
  run++;
  releaseScreen();
  publish({ recording: false });
};

// A stop while the microphone starts cancels the start.
export const stopVoice = () => {
  if (current) {
    void finish("");
  } else if (snapshot.recording && !stopping) {
    cancelStart();
  }
};

export const toggleVoice = (key: string, fieldId: string) => {
  if (snapshot.recording) {
    stopVoice();
  } else {
    void start(key, fieldId);
  }
};

// The recording stops when no mounted input has its draft key.
const stopWithoutInput = () => {
  if (snapshot.recording && !inputs.some((input) => input.key === snapshot.key)) {
    stopVoice();
  }
};

export const voiceSupported =
  Boolean(navigator.mediaDevices?.getUserMedia) && typeof AudioWorkletNode !== "undefined";

// Mounts an input for the draft key. insert puts the text of a conversion at the cursor of the field. The call that
// this function gives unmounts the input.
export const registerVoiceInput = (
  key: string,
  fieldId: string,
  insert: (text: string) => void,
) => {
  const input = { key, fieldId, insert };
  inputs.push(input);
  return () => {
    inputs.splice(inputs.indexOf(input), 1);
    queueMicrotask(stopWithoutInput);
  };
};
