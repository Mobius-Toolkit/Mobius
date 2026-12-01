import { BunHttpClient, BunRuntime, BunServices } from "@effect/platform-bun";
import { Layer } from "effect";
import { Database } from "./Database.ts";
import { Devices } from "./Devices.ts";
import { HttpServerLayer } from "./Http.ts";
import { Usage } from "./Usage.ts";
import { Voice } from "./Voice.ts";

const Application = HttpServerLayer.pipe(
  Layer.provide([Usage.layer, Devices.layer, Voice.layer]),
  Layer.provide(Database.layer),
  Layer.provide([BunServices.layer, BunHttpClient.layer]),
);

Layer.launch(Application).pipe(BunRuntime.runMain);
