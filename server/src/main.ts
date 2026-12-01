import { BunRuntime } from "@effect/platform-bun";
import { Layer } from "effect";
import { Database } from "./Database.ts";
import { HttpServerLayer } from "./Http.ts";
import { Usage } from "./Usage.ts";

const Application = HttpServerLayer.pipe(Layer.provide(Usage.layer), Layer.provide(Database.layer));

Layer.launch(Application).pipe(BunRuntime.runMain);
