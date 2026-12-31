#!/usr/bin/env bun
// kairos CLI — `kairos dev`, `kairos build --target web`, and `--help` / `-h`.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Predicate, Schema } from "effect";
import { BUILD_TARGETS, defineApp, type BuildTarget, type ResolvedAppConfig } from "./app.ts";
import { buildWebTarget, startWebDev } from "./web.ts";

const TargetSchema = Schema.Literals(BUILD_TARGETS);
const PortSchema = Schema.NumberFromString.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
);

const decodeTarget = Schema.decodeUnknownSync(TargetSchema);
const decodePort = Schema.decodeUnknownSync(PortSchema);

export const KAIROS_CLI_HELP = [
  "Usage: kairos <command> [options]",
  "",
  "Commands:",
  "  dev     Start Vite 8 WebGPU dev server for kairos.config.ts",
  "  build   Build production web bundle (dist/web)",
  "",
  "Options:",
  "  --root <dir>     Project directory containing kairos.config.ts (default: cwd)",
  "  --port <port>    Dev server port override (1..65535)",
  "  --target <web>   Build target (default: web)",
  "  -h, --help       Show this help message",
].join("\n");

export interface ParsedCliCommand {
  readonly command: "dev" | "build" | "help";
  readonly root: string;
  readonly target: BuildTarget;
  readonly port?: number;
}

export function parseKairosCli(argv: ReadonlyArray<string>): ParsedCliCommand {
  const { positionals, values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: true,
    options: {
      target: { type: "string" },
      root: { type: "string" },
      port: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const root = resolve(values.root ?? process.cwd());
  if (values.help === true || positionals[0] === "help") {
    return { command: "help", root, target: "web" };
  }
  const cmd = positionals[0];
  if (cmd !== "dev" && cmd !== "build") {
    throw new RangeError(`Expected command "dev" or "build", got "${cmd ?? ""}"`);
  }
  const target: BuildTarget = values.target === undefined ? "web" : decodeTarget(values.target);
  const port = values.port === undefined ? undefined : decodePort(values.port);
  return port === undefined ? { command: cmd, root, target } : { command: cmd, root, target, port };
}

export async function loadAppConfig(rootDir: string): Promise<ResolvedAppConfig> {
  const configPath = join(resolve(rootDir), "kairos.config.ts");
  if (!existsSync(configPath)) throw new RangeError(`Missing kairos.config.ts in "${rootDir}"`);
  const loaded: unknown = await import(pathToFileURL(configPath).href);
  if (!Predicate.isObject(loaded) || !("default" in loaded)) {
    throw new RangeError(`kairos.config.ts in "${rootDir}" must default-export defineApp({ title, entry })`);
  }
  return defineApp(loaded.default);
}

export async function runKairosCli(argv: ReadonlyArray<string>): Promise<void> {
  const parsed = parseKairosCli(argv);
  if (parsed.command === "help") {
    console.log(KAIROS_CLI_HELP);
    return;
  }
  const baseConfig = await loadAppConfig(parsed.root);
  const config: ResolvedAppConfig = parsed.port === undefined ? baseConfig : { ...baseConfig, port: parsed.port };

  if (parsed.command === "dev") {
    const started = await startWebDev(parsed.root, config);
    console.log(`[kairos] dev (${parsed.target}) running at ${started.url}`);
    const shutdown = (): void => {
      void started.close().finally(() => {
        process.exit(0);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }
  const outDir = await buildWebTarget(parsed.root, config);
  console.log(`[kairos] built web target -> ${outDir}`);
}

if (import.meta.main) {
  await runKairosCli(Bun.argv.slice(2));
}
