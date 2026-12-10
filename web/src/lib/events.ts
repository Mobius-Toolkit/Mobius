import { Effect, Schema } from "effect";

export const retryDelay = 3000;
export const startLimit = 3000;

// Calls reload at each open of the source except the first one that has no error before it. The caller reads the data
// when it gets the source, so that open needs no read. After an error the read can have failed, so the next open reads.
export function onReopen(source: EventTarget, reload: () => void) {
  let first = true;
  const handleOpen = () => {
    if (first) {
      first = false;
      return;
    }
    reload();
  };
  const handleError = () => {
    first = false;
  };
  source.addEventListener("open", handleOpen);
  source.addEventListener("error", handleError);
  return () => {
    source.removeEventListener("open", handleOpen);
    source.removeEventListener("error", handleError);
  };
}

// Calls the listener with the data of each event of the name. The data must decode with the schema. An event with data
// that does not decode gets a warning and does not call the listener.
export function onEvent<Value>(
  source: EventTarget,
  name: string,
  schema: Schema.Decoder<Value>,
  listener: (data: Value) => void,
) {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  const handle = (event: Event) => {
    if (!(event instanceof MessageEvent) || typeof event.data !== "string") {
      return;
    }
    Effect.runFork(
      decode(event.data).pipe(
        Effect.flatMap((data) => Effect.sync(() => listener(data))),
        Effect.catchTag("SchemaError", (error) =>
          Effect.logWarning(`The live event ${name} has no valid data`, error.message),
        ),
      ),
    );
  };
  source.addEventListener(name, handle);
  return () => source.removeEventListener(name, handle);
}
