#!/usr/bin/env bun
// kairos CLI — `kairos dev`, `kairos build --target web`, `kairos inspect <glb>`, `kairos preview`, `kairos shot`, `kairos doctor`, `kairos bench`.
// Installs `installPeerDedupe(entry)` BEFORE dynamically importing any backend command so `link:` games never load duplicate `three` or `pixi.js`!

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import pkg from "../../package.json" with { type: "json" };
import { installPeerDedupe } from "./_dedupe.ts";
import { parseAppConfig } from "./app.ts";
import { buildWebTarget, startWebDev } from "./web.ts";

const oneLine = (cause: unknown): string =>
  (Predicate.isError(cause) ? cause.message : String(cause)).replaceAll(/\s+/gu, " ").trim();

const userError = (prefix: string) => (cause: unknown): CliError.UserError =>
  new CliError.UserError({ cause, userMessage: `${prefix}${oneLine(cause)}` });

/** Writes a single JSON line to stdout and awaits full pipe flush so large payloads (>64 KB) never truncate before exit! */
function writeJsonLine(payload: unknown): Promise<void> {
  return new Promise((ok, fail) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (err !== undefined && err !== null) fail(err);
      else ok();
    });
  });
}

const STDOUT_CONSOLE_KEYS: ReadonlyArray<string> = ["log", "info", "debug", "table", "dir", "dirxml", "group", "groupCollapsed", "groupEnd", "count", "countReset", "timeLog"];

const toStderr = (...a: unknown[]): void => { console.error(...a); };

/** Redirects ALL stdout-writing console methods to stderr during `--json` runs (stays active for the one-shot CLI process so late timers can't pollute stdout!). */
async function runWithJsonGuard<T>(jsonMode: boolean, run: () => Promise<T>): Promise<T> {
  if (!jsonMode) return run();
  for (const k of STDOUT_CONSOLE_KEYS) Reflect.set(console, k, toStderr);
  try {
    return await run();
  } catch (err: unknown) {
    await writeJsonLine({ ok: false, error: oneLine(err) });
    throw err;
  }
}

const root = Flag.Directory("root").pipe(Flag.withDescription("Project directory containing kairos.config.ts"), Flag.withDefault("."));
const port = Flag.Int("port").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))), Flag.withDescription("Dev server port override (1..65535)"), Flag.optional);
const devEntry = Flag.String("entry").pipe(Flag.withDescription("Optional isolated .ts model/scene/view2d/slash file to preview directly without kairos.config.ts"), Flag.optional);
const jsonFlag = Flag.Boolean("json").pipe(Flag.withDescription("Emit structured machine-readable JSON on stdout (for Kairos Studio & agents)"), Flag.withDefault(false));
const target = Flag.Literals("target", ["web", "native"]).pipe(Flag.withDescription("Build target (web | native)"), Flag.withDefault("web"));
const nativeRenderer = Flag.Literals("renderer", ["webgpu", "hybrid"]).pipe(Flag.withDescription("ThreeRT native renderer (hybrid | webgpu, native target only)"), Flag.withDefault("hybrid"));
const nativeQuality = Flag.Literals("quality", ["low", "medium", "high", "ultra"]).pipe(Flag.withDescription("ThreeRT hybrid quality preset (native target only)"), Flag.withDefault("medium"));
const threeRTDirFlag = Flag.Directory("threert-dir").pipe(Flag.withDescription("Optional path to local ThreeRT checkout (defaults to KAIROS_THREERT_DIR)"), Flag.optional);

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

const dev = Command.make("dev", { root, port, entry: devEntry }, Effect.fnUntraced(function*(flags) {
  const isolated = Option.getOrUndefined(flags.entry);
  const config = isolated === undefined
    ? yield* loadConfig(flags.root)
    : { title: `Kairos Preview — ${isolated}`, entry: isolated, outDir: "dist", port: Option.getOrElse(flags.port, () => 5173), lang: "en" };
  const server = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startWebDev(
        flags.root,
        { ...config, port: Option.getOrElse(flags.port, () => config.port) },
        isolated === undefined ? undefined : { isolatedEntry: isolated },
      ),
      catch: userError(""),
    }),
    (started) => Effect.promise(() => started.close()),
  );
  yield* Console.log(`[kairos] dev running at ${server.url}`);
  return yield* Effect.never;
}, Effect.scoped)).pipe(Command.withDescription("Start the WebGPU dev server (or preview one isolated file with --entry)"));

const build = Command.make(
  "build",
  { root, target, renderer: nativeRenderer, quality: nativeQuality, threeRTDir: threeRTDirFlag },
  Effect.fnUntraced(function*(flags) {
    const config = yield* loadConfig(flags.root);
    if (flags.target === "native") {
      const threeRTDir = Option.getOrUndefined(flags.threeRTDir);
      const res = yield* Effect.tryPromise({
        try: async () => {
          const { buildNativeTarget } = await import("./native.ts");
          return buildNativeTarget(flags.root, config, {
            renderer: flags.renderer,
            quality: flags.quality,
            ...(threeRTDir === undefined ? {} : { threeRTDir }),
          });
        },
        catch: userError(""),
      });
      const mb = (res.binaryBytes / (1024 * 1024)).toFixed(2);
      yield* Console.log(`[kairos] built native (${res.renderer}, zero-webview) -> ${res.binaryPath} (${mb} MiB)`);
      return;
    }
    const outDir = yield* Effect.tryPromise({ try: () => buildWebTarget(flags.root, config), catch: userError("") });
    yield* Console.log(`[kairos] built ${flags.target} target -> ${outDir}`);
  }),
).pipe(Command.withDescription("Build production bundle into <outDir>/web or Zero-WebView ThreeRT native binary into <outDir>/native"));

const glbFile = Argument.String("glb").pipe(Argument.withDescription("Path to a .glb asset"));
const inspect = Command.make("inspect", { glb: glbFile, json: jsonFlag }, Effect.fnUntraced(function*(args) {
  const res = yield* Effect.tryPromise({
    try: () => runWithJsonGuard(args.json, async () => {
      installPeerDedupe(args.glb);
      const { formatGlbInspection, inspectGlb } = await import("./inspect.ts");
      const data = inspectGlb(resolve(args.glb));
      return { data, text: formatGlbInspection(data) };
    }),
    catch: userError("Failed to inspect GLB: "),
  });
  if (args.json) yield* Effect.promise(() => writeJsonLine({ ok: true, ...res.data }));
  else yield* Console.log(res.text);
})).pipe(Command.withDescription("Inspect a GLB asset (clips, bones, bounds, triangles, emissive) without DOM"));

const previewFile = Argument.String("file").pipe(Argument.withDescription("Path to a .ts model/cues/view2d module or .glb asset"));
const previewOut = Flag.String("out").pipe(Flag.withDescription("Output PNG path"), Flag.withDefault("preview.png"));
const previewClip = Flag.String("clip").pipe(Flag.withDescription("Clip name to render animation strip"), Flag.optional);
const previewCue = Flag.String("cue").pipe(Flag.withDescription("Cue ID to render VFX strip"), Flag.optional);
const previewSound = Flag.String("sound").pipe(Flag.withDescription("Sound ID (or '*' / audio file) to render Waveform + Spectrogram PNG & metrics"), Flag.optional);
const previewCompare = Flag.String("compare").pipe(Flag.withDescription("Optional prior PNG path to composite side-by-side (BEFORE | AFTER) into --out"), Flag.optional);
const publicDirFlag = Flag.Directory("public-dir").pipe(Flag.withDescription("Public directory for resolving web-root /sounds/... and /assets/... audio URLs"), Flag.optional);
const previewFrames = Flag.Int("frames").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 12 }))), Flag.withDefault(6));

const preview = Command.make(
  "preview",
  { file: previewFile, out: previewOut, clip: previewClip, cue: previewCue, sound: previewSound, compare: previewCompare, publicDir: publicDirFlag, frames: previewFrames, json: jsonFlag },
  Effect.fnUntraced(function*(args) {
    const clip = Option.getOrUndefined(args.clip);
    const cue = Option.getOrUndefined(args.cue);
    const sound = Option.getOrUndefined(args.sound);
    const compare = Option.getOrUndefined(args.compare);
    const publicDir = Option.getOrUndefined(args.publicDir);
    const result = yield* Effect.tryPromise({
      try: () => runWithJsonGuard(args.json, async () => {
        installPeerDedupe(args.file);
        const { runPreviewDetailed } = await import("./preview.ts");
        return runPreviewDetailed({
          file: args.file,
          out: args.out,
          frames: args.frames,
          ...(clip === undefined ? {} : { clip }),
          ...(cue === undefined ? {} : { cue }),
          ...(sound === undefined ? {} : { sound }),
          ...(compare === undefined ? {} : { compare }),
          ...(publicDir === undefined ? {} : { publicDir }),
        });
      }),
      catch: userError("kairos preview failed: "),
    });
    if (args.json) yield* Effect.promise(() => writeJsonLine(result));
    else yield* Console.log(result.summary);
  }),
).pipe(Command.withDescription("Render Dawn contact sheet (3D/2D), audio Waveform+Spectrogram PNG, or BEFORE|AFTER --compare (0 Chrome)"));

const shotEntry = Flag.String("entry").pipe(Flag.withDescription("Shot script default-exporting async ({ canvas, adapter, device, width, height, saveFrame }) => void"));
const shotOut = Flag.String("out").pipe(Flag.withDescription("Output directory for PNGs or .mp4 file path for film mode"), Flag.withDefault("shots"));
const shotW = Flag.Int("width").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 }))), Flag.withDefault(1280));
const shotH = Flag.Int("height").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 }))), Flag.withDefault(720));
const shotFps = Flag.Int("fps").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 }))), Flag.withDefault(30));
const shotWav = Flag.String("wav").pipe(Flag.withDescription("Optional WAV audio track to mux in .mp4 film mode"), Flag.optional);

const shot = Command.make("shot", { entry: shotEntry, out: shotOut, width: shotW, height: shotH, fps: shotFps, wav: shotWav, publicDir: publicDirFlag }, Effect.fnUntraced(function*(flags) {
  const wav = Option.getOrUndefined(flags.wav);
  const publicDir = Option.getOrUndefined(flags.publicDir);
  const saved = yield* Effect.tryPromise({
    try: async () => {
      installPeerDedupe(flags.entry);
      const { runDawnShot } = await import("./shot.ts");
      return runDawnShot({
        entry: flags.entry,
        out: flags.out,
        width: flags.width,
        height: flags.height,
        fps: flags.fps,
        ...(wav === undefined ? {} : { wav }),
        ...(publicDir === undefined ? {} : { publicDir }),
      });
    },
    catch: userError("kairos shot failed: "),
  });
  yield* Console.log(`[kairos shot] saved ${String(saved.length)} artifact(s): ${saved.join(", ")}`);
})).pipe(Command.withDescription("Render headless WebGPU PNG frames or .mp4 film via Dawn (3D & 2D, 0 Chrome)"));

const doctorFile = Argument.String("file").pipe(Argument.withDescription("Path to a .ts 3D/2D scene or model module or .glb asset"));
const docMaxDraws = Flag.Int("max-draws").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))), Flag.withDefault(150));
const docMaxLights = Flag.Int("max-lights").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 128 }))), Flag.withDefault(4));
const docMaxTex = Flag.Int("max-tex").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 16_384 }))), Flag.withDefault(1024));
const docAudio = Flag.Boolean("audio").pipe(Flag.withDescription("Audit SoundDef exports or audio file (RMS/Peak/Crest/DC/bands/issues)"), Flag.withDefault(false));

const doctor = Command.make("doctor", { file: doctorFile, maxDraws: docMaxDraws, maxLights: docMaxLights, maxTex: docMaxTex, audio: docAudio, publicDir: publicDirFlag, json: jsonFlag }, Effect.fnUntraced(function*(args) {
  const publicDir = Option.getOrUndefined(args.publicDir);
  const report = yield* Effect.tryPromise({
    try: () => runWithJsonGuard(args.json, async () => {
      installPeerDedupe(args.file);
      const { runDoctor } = await import("./doctor.ts");
      return runDoctor(args.file, {
        maxDraws: args.maxDraws,
        maxLights: args.maxLights,
        maxTextureSize: args.maxTex,
        audio: args.audio,
        ...(publicDir === undefined ? {} : { publicDir }),
      });
    }),
    catch: userError("kairos doctor failed: "),
  });
  if (args.json) {
    yield* Effect.promise(() => writeJsonLine(report));
  } else {
    yield* Console.log(report.summary);
    for (const issue of report.issues) yield* Console.log(`  - [${issue.code}] ${issue.object}: ${issue.message}`);
  }
  if (!report.ok) return yield* userError("kairos doctor found issues: ")(`${String(report.issues.length)} defect(s)`);
})).pipe(Command.withDescription("Audit 3D/2D scene, model, or GLB against budget and visual invariants without GPU"));

const benchEntry = Argument.String("entry").pipe(Argument.withDescription("Bench script default-exporting async ({ canvas, adapter, device, width, height }) => { render(i), dispose?() }"));
const benchFrames = Flag.Int("frames").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 600 }))), Flag.withDefault(60));
const benchWarmup = Flag.Int("warmup").pipe(Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 120 }))), Flag.withDefault(10));

const bench = Command.make("bench", { entry: benchEntry, width: shotW, height: shotH, frames: benchFrames, warmup: benchWarmup, json: jsonFlag }, Effect.fnUntraced(function*(args) {
  const report = yield* Effect.tryPromise({
    try: () => runWithJsonGuard(args.json, async () => {
      installPeerDedupe(args.entry);
      const { runDawnBench } = await import("./bench.ts");
      return runDawnBench({ entry: args.entry, width: args.width, height: args.height, frames: args.frames, warmup: args.warmup });
    }),
    catch: userError("kairos bench failed: "),
  });
  if (args.json) yield* Effect.promise(() => writeJsonLine({ ok: true, ...report }));
  else yield* Console.log(report.summary);
})).pipe(Command.withDescription("Measure native Dawn WebGPU ms/frame (p50/p95/max), draws & triangles for 3D or 2D (0 Chrome)"));

const terrainInput = Flag.String("input").pipe(Flag.withDescription("Path to Talus 4.1 16-bit .png or .r16/.raw heightmap (omit with --demo)"), Flag.optional);
const terrainMeta = Flag.String("meta").pipe(Flag.withDescription("Optional Talus JSON sidecar (heightmap_rivers.json, stitch.json, or generic meta)"), Flag.optional);
const terrainOut = Flag.String("out").pipe(Flag.withDescription("Output directory for browser-ready terrain.r16 + terrain.json"), Flag.withDefault("terrain-out"));
const terrainCrop = Flag.String("crop").pipe(Flag.withDescription("Optional crop region as x,z,cols,rows"), Flag.optional);
const terrainCell = Flag.String("cell-size").pipe(Flag.withDescription("Optional cell spacing override in metres (positive number)"), Flag.optional);
const terrainDemo = Flag.Boolean("demo").pipe(Flag.withDescription("Generate a deterministic 65x65 continuous river-valley demo terrain"), Flag.withDefault(false));

const terrain = Command.make(
  "terrain",
  { input: terrainInput, meta: terrainMeta, out: terrainOut, crop: terrainCrop, cellSize: terrainCell, demo: terrainDemo },
  Effect.fnUntraced(function*(flags) {
    const input = Option.getOrUndefined(flags.input);
    const meta = Option.getOrUndefined(flags.meta);
    const cropRaw = Option.getOrUndefined(flags.crop);
    const cellRaw = Option.getOrUndefined(flags.cellSize);
    const result = yield* Effect.tryPromise({
      try: async () => {
        const cellSize = cellRaw === undefined ? undefined : (() => {
          const parsed = Number(cellRaw);
          if (!Number.isFinite(parsed) || parsed <= 0) throw new RangeError(`Invalid --cell-size "${cellRaw}" (expected positive number)`);
          return parsed;
        })();
        const { generateDemoTerrain, importTalusTerrain, parseCropSpec } = await import("./terrain.ts");
        if (flags.demo) return generateDemoTerrain(flags.out, 65, cellSize ?? 4);
        if (input === undefined) throw new RangeError("Pass --input <file> or --demo to kairos terrain");
        return importTalusTerrain({
          input,
          outDir: flags.out,
          ...(meta === undefined ? {} : { meta }),
          ...(cropRaw === undefined ? {} : { crop: parseCropSpec(cropRaw) }),
          ...(cellSize === undefined ? {} : { cellSize }),
        });
      },
      catch: userError("kairos terrain failed: "),
    });
    yield* Console.log(result.summary);
  }),
).pipe(Command.withDescription("Import Talus 4.1 16-bit PNG/R16 terrain (+ optional --crop) or generate a river-valley demo (0 Three.js)"));

const kairos = Command.make("kairos").pipe(Command.withSubcommands([dev, build, inspect, preview, shot, doctor, bench, terrain]));

if (import.meta.main) {
  Command.run(kairos, { version: pkg.version }).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
