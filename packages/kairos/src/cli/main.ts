#!/usr/bin/env bun
// kairos CLI — `kairos dev` and `kairos build --target web`.

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import pkg from "../../package.json" with { type: "json" };
import { parseAppConfig } from "./app.ts";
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

const kairos = Command.make("kairos").pipe(Command.withSubcommands([dev, build]));

if (import.meta.main) {
  Command.run(kairos, { version: pkg.version }).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
