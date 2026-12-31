#!/usr/bin/env bun
// kairos CLI — `kairos dev`, `kairos build --target web`, `kairos inspect <glb>`, and `kairos shot`.

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import pkg from "../../package.json" with { type: "json" };
import { parseAppConfig } from "./app.ts";
import { formatGlbInspection, inspectGlb } from "./inspect.ts";
import { runDawnShot } from "./shot.ts";
import { buildWebTarget, startWebDev } from "./web.ts";

const oneLine = (cause: unknown): string =>
  (Predicate.isError(cause) ? cause.message : String(cause)).replaceAll(/\s+/gu, " ").trim();

const userError = (prefix: string) => (cause: unknown): CliError.UserError =>
  new CliError.UserError({ cause, userMessage: `${prefix}${oneLine(cause)}` });

const root = Flag.Directory("root").pipe(
  Flag.withDescription("Project directory containing kairos.config.ts"),
  Flag.withDefault("."),
);
const port = Flag.Int("port").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  Flag.withDescription("Dev server port override (1..65535)"),
  Flag.optional,
);
const target = Flag.Literals("target", ["web"]).pipe(Flag.withDescription("Build target"), Flag.withDefault("web"));

const loadConfig = Effect.fnUntraced(function*(rootDir: string) {
  const path = join(resolve(rootDir), "kairos.config.ts");
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(path))) return yield* userError("Missing ")(path);
  return yield* Effect.tryPromise({
    try: async () => {
      const loaded: unknown = await import(pathToFileURL(path).href);
      return parseAppConfig(Predicate.hasProperty(loaded, "default") ? loaded.default : undefined);
    },
    catch: userError("Invalid kairos.config.ts: "),
  });
});

const dev = Command.make("dev", { root, port }, Effect.fnUntraced(function*(flags) {
  const config = yield* loadConfig(flags.root);
  const server = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startWebDev(flags.root, { ...config, port: Option.getOrElse(flags.port, () => config.port) }),
      catch: userError(""),
    }),
    (started) => Effect.promise(() => started.close()),
  );
  yield* Console.log(`[kairos] dev running at ${server.url}`);
  return yield* Effect.never;
}, Effect.scoped)).pipe(Command.withDescription("Start the WebGPU dev server"));

const build = Command.make("build", { root, target }, Effect.fnUntraced(function*(flags) {
  const config = yield* loadConfig(flags.root);
  const outDir = yield* Effect.tryPromise({ try: () => buildWebTarget(flags.root, config), catch: userError("") });
  yield* Console.log(`[kairos] built ${flags.target} target -> ${outDir}`);
})).pipe(Command.withDescription("Build the production bundle into <outDir>/web"));

const glbFile = Argument.String("glb").pipe(Argument.withDescription("Path to a .glb asset"));
const inspect = Command.make("inspect", { glb: glbFile }, Effect.fnUntraced(function*(args) {
  const info = yield* Effect.try({
    try: () => inspectGlb(resolve(args.glb)),
    catch: userError("Failed to inspect GLB: "),
  });
  yield* Console.log(formatGlbInspection(info));
})).pipe(Command.withDescription("Inspect a GLB asset (clips, bones, bounds, triangles, emissive) without DOM"));

const shotEntry = Flag.String("entry").pipe(Flag.withDescription("Shot script default-exporting async ({ canvas, device, width, height, saveFrame }) => void"));
const shotOut = Flag.String("out").pipe(Flag.withDescription("Output directory for PNG frames"), Flag.withDefault("shots"));
const shotW = Flag.Int("width").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 }))), Flag.withDefault(1280));
const shotH = Flag.Int("height").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 }))), Flag.withDefault(720));

const shot = Command.make("shot", { entry: shotEntry, out: shotOut, width: shotW, height: shotH }, Effect.fnUntraced(function*(flags) {
  const saved = yield* Effect.tryPromise({
    try: () => runDawnShot({ entry: flags.entry, outDir: flags.out, width: flags.width, height: flags.height }),
    catch: userError("kairos shot failed: "),
  });
  yield* Console.log(`[kairos shot] saved ${String(saved.length)} PNG(s): ${saved.join(", ")}`);
})).pipe(Command.withDescription("Render headless WebGPU PNG frames via optional Dawn (bun-webgpu)"));

const kairos = Command.make("kairos").pipe(Command.withSubcommands([dev, build, inspect, shot]));

if (import.meta.main) {
  Command.run(kairos, { version: pkg.version }).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
