// kairos/cli/native — Zero-WebView native desktop builder over ThreeRT (Rust + wgpu + JSC + Skia/HarfBuzz, zero Electron/WebView).
// Compiles project entry via Vite 8 (deduped three/effect, `import.meta.env` stripped for JSC), links with ThreeRT's native WebGPURenderer
// shim, mounts `public/` at exact web-root `/`, strips `hud.js` (Zero WebView), and stages the standalone native binary into `<outDir>/native`.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { build as viteBuild } from "vite";
import type { ResolvedAppConfig } from "./app.ts";

export type NativeRendererKind = "webgpu" | "hybrid";
export type NativeQualityPreset = "low" | "medium" | "high" | "ultra";

export interface NativeBuildOptions {
  readonly renderer?: NativeRendererKind;
  readonly quality?: NativeQualityPreset;
  readonly threeRTDir?: string;
}

export interface NativeBuildResult {
  readonly outDir: string;
  readonly binaryPath: string;
  readonly renderer: NativeRendererKind;
  readonly quality: NativeQualityPreset;
  readonly zeroWebView: true;
  readonly binaryBytes: number;
  readonly bundleBytes: number;
  readonly publicAssetCount: number;
}

const BUILD_MARKER_FILE = ".kairos-build";
const SHARED_VITE_RESOLVE = { dedupe: ["three", "pixi.js", "effect"] };

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  gif: "image/gif",
  avif: "image/avif",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  ktx2: "image/ktx2",
  json: "application/json",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  wasm: "application/wasm",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/aac",
  txt: "text/plain",
  r16: "application/octet-stream",
  bin: "application/octet-stream",
};

const statOf = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function realPathOf(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  if (statOf(path) !== undefined) throw new RangeError(`Dangling symlink: "${path}"`);
  return join(realPathOf(dirname(path)), basename(path));
}

export function resolveNativeOutDir(absRoot: string, config: ResolvedAppConfig): string {
  const root = realPathOf(absRoot);
  const entry = realPathOf(join(absRoot, config.entry));
  const entryDir = dirname(entry);
  const publicDir = realPathOf(join(absRoot, "public"));
  const outDir = join(absRoot, config.outDir, "native");
  for (const dir of [realPathOf(dirname(outDir)), realPathOf(outDir)]) {
    if (dir === root || !isWithin(root, dir)) throw new RangeError(`outDir must stay inside the project root: "${config.outDir}"`);
    if (isWithin(dir, entry) || (entryDir !== root && isWithin(entryDir, dir))) {
      throw new RangeError(`outDir overlaps the source directory of the entry: "${config.outDir}"`);
    }
    if (isWithin(publicDir, dir) || isWithin(dir, publicDir)) throw new RangeError(`outDir overlaps the public directory: "${config.outDir}"`);
  }
  const existing = statOf(outDir);
  if (existing === undefined) return outDir;
  if (!existing.isDirectory()) throw new RangeError(`"${outDir}" exists and is not a directory`);
  if (statOf(join(outDir, BUILD_MARKER_FILE))?.isFile() !== true && readdirSync(outDir).length > 0) {
    throw new RangeError(`Refusing to empty "${outDir}": it has files and no ${BUILD_MARKER_FILE} marker from a previous kairos build`);
  }
  return outDir;
}

export function slugifyAppName(title: string): string {
  const cleaned = title
    .normalize("NFKD")
    .replaceAll(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return cleaned.length > 0 ? cleaned : "kairos-app";
}

export function resolveThreeRTDir(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.KAIROS_THREERT_DIR,
    join(homedir(), ".local", "share", "kairos", "ThreeRT"),
    join(homedir(), ".cache", "ci-tmp", "kairos-threert-lab", "ThreeRT"),
  ];
  for (const raw of candidates) {
    if (raw === undefined || raw.trim().length === 0) continue;
    const dir = resolve(raw);
    if (existsSync(join(dir, "tools", "build.ts"))) return dir;
  }
  throw new RangeError(
    "ThreeRT runtime directory not found. Set KAIROS_THREERT_DIR or pass --threert-dir <path-to-ThreeRT> (clone https://github.com/meshy-dev/ThreeRT).",
  );
}

function makeTempStageDir(): string {
  const base = process.env.TMPDIR ?? join(homedir(), ".cache", "ci-tmp", "kairos-engine");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "kairos-native-"));
}

function isThreeExternal(id: string): boolean {
  return (
    id === "three" ||
    id === "three/webgpu" ||
    id === "three/tsl" ||
    id.startsWith("three/addons/") ||
    id === "@threert/three" ||
    id.startsWith("@threert/three/")
  );
}

async function compileSingleChunkEntry(absRoot: string, entryFile: string, stageDir: string): Promise<string> {
  const distDir = join(stageDir, "dist");
  await viteBuild({
    root: absRoot,
    base: "./",
    configFile: false,
    logLevel: "error",
    publicDir: false,
    resolve: SHARED_VITE_RESOLVE,
    define: {
      "import.meta.env": "{}",
      "import.meta.hot": "undefined",
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      minify: false,
      target: "es2022",
      lib: {
        entry: entryFile,
        formats: ["es"],
        fileName: () => "entry.mjs",
      },
      rolldownOptions: {
        external: isThreeExternal,
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
  const built = join(distDir, "entry.mjs");
  if (!existsSync(built)) throw new RangeError(`Vite failed to emit single-chunk native entry at ${built}`);
  return built;
}

function collectPublicAssets(
  publicDir: string,
  assetsOutDir: string,
  baseDir = publicDir,
  files: Record<string, readonly [string, string]> = {},
): Record<string, readonly [string, string]> {
  if (!existsSync(publicDir)) return files;
  for (const ent of readdirSync(publicDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const full = join(publicDir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      collectPublicAssets(full, assetsOutDir, baseDir, files);
      continue;
    }
    if (!ent.isFile()) continue;
    const bytes = readFileSync(full);
    const id = createHash("sha256").update(bytes).digest("hex");
    mkdirSync(assetsOutDir, { recursive: true });
    const target = join(assetsOutDir, id);
    if (!existsSync(target)) writeFileSync(target, bytes);
    const ext = extname(full).slice(1).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const webPath = `/${relative(baseDir, full).split(sep).join("/")}`;
    files[webPath] = [id, mime];
  }
  return files;
}

function injectPublicAssets(samplePath: string, publicFiles: Record<string, readonly [string, string]>): void {
  const keys = Object.keys(publicFiles);
  if (keys.length === 0) return;
  const original = readFileSync(samplePath, "utf8");
  const patch = `Object.assign((__native.sys.files??={}),${JSON.stringify(publicFiles)});\n`;
  const marker = "Object.assign(__native.sys,";
  const idx = original.indexOf(marker);
  if (idx === -1) {
    writeFileSync(samplePath, patch + original, "utf8");
    return;
  }
  const lineEnd = original.indexOf("\n", idx);
  if (lineEnd === -1) {
    writeFileSync(samplePath, `${original}\n${patch}`, "utf8");
    return;
  }
  writeFileSync(samplePath, `${original.slice(0, lineEnd + 1)}${patch}${original.slice(lineEnd + 1)}`, "utf8");
}

function ensureThreeRTBinary(threeRTDir: string, renderer: NativeRendererKind): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  const binPath = join(threeRTDir, "out", renderer, `threert-${renderer}${ext}`);
  if (existsSync(binPath)) return binPath;
  const build = spawnSync("node", [join(threeRTDir, "tools", "build.ts"), "--renderer", renderer], {
    cwd: threeRTDir,
    encoding: "utf8",
  });
  if (build.status !== 0 || !existsSync(binPath)) {
    throw new RangeError(
      `ThreeRT native host binary missing at ${binPath} and auto-build failed:\n${(build.stderr || build.stdout || "").slice(-1000)}`,
    );
  }
  return binPath;
}

export async function buildNativeTarget(
  rootDir: string,
  config: ResolvedAppConfig,
  options: NativeBuildOptions = {},
): Promise<NativeBuildResult> {
  const absRoot = resolve(rootDir);
  const entryFile = resolve(absRoot, config.entry);
  if (!existsSync(entryFile)) throw new RangeError(`Missing app entry file: "${entryFile}"`);
  const renderer: NativeRendererKind = options.renderer ?? "hybrid";
  const quality: NativeQualityPreset = options.quality ?? "medium";
  const threeRTDir = resolveThreeRTDir(options.threeRTDir);
  const outDir = resolveNativeOutDir(absRoot, config);
  const hostBinary = ensureThreeRTBinary(threeRTDir, renderer);
  const stageDir = makeTempStageDir();

  try {
    const stagedEntry = await compileSingleChunkEntry(absRoot, entryFile, stageDir);
    const stageOut = join(stageDir, "out");
    mkdirSync(stageOut, { recursive: true });

    const link = spawnSync(
      "node",
      [
        join(threeRTDir, "tools", "build.ts"),
        "--renderer",
        "hybrid",
        "--entry",
        stagedEntry,
        "--bundler",
        "esbuild",
        "--js-only",
        "--quality",
        quality,
        "--out",
        stageOut,
      ],
      { cwd: threeRTDir, encoding: "utf8" },
    );
    if (link.status !== 0) {
      throw new RangeError(`ThreeRT native linker failed:\n${(link.stderr || link.stdout || "").slice(-1200)}`);
    }

    // Zero WebView: never stage `hud.js` (DOM overlay presentation script).
    rmSync(join(stageOut, "hud.js"), { force: true });

    // Mount project `public/` at exact web-root `/` so `/assets/*` and `/sounds/*` match `kairos dev` 1:1.
    const publicFiles = collectPublicAssets(join(absRoot, "public"), join(stageOut, "_assets"));
    const stagedSample = join(stageOut, "sample.js");
    injectPublicAssets(stagedSample, publicFiles);

    // Atomic promotion into `<outDir>/native` only after every build & link step succeeded!
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, BUILD_MARKER_FILE), "");

    for (const file of ["runtime.js", "sample.js"]) {
      copyFileSync(join(stageOut, file), join(outDir, file));
    }
    const stagedAssets = join(stageOut, "_assets");
    if (existsSync(stagedAssets)) {
      mkdirSync(join(outDir, "_assets"), { recursive: true });
      for (const id of readdirSync(stagedAssets)) {
        copyFileSync(join(stagedAssets, id), join(outDir, "_assets", id));
      }
    }

    const ext = process.platform === "win32" ? ".exe" : "";
    const binaryName = `${slugifyAppName(config.title)}${ext}`;
    const binaryPath = join(outDir, binaryName);
    copyFileSync(hostBinary, binaryPath);
    if (process.platform !== "win32") chmodSync(binaryPath, 0o755);

    const binaryBytes = statSync(binaryPath).size;
    const bundleBytes = statSync(join(outDir, "sample.js")).size;
    const publicAssetCount = Object.keys(publicFiles).length;
    writeFileSync(
      join(outDir, "manifest.json"),
      `${JSON.stringify(
        {
          title: config.title,
          target: "native",
          runtime: "threert",
          renderer,
          quality,
          zeroWebView: true,
          binary: binaryName,
          binaryBytes,
          bundleBytes,
          publicAssetCount,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    return {
      outDir,
      binaryPath,
      renderer,
      quality,
      zeroWebView: true,
      binaryBytes,
      bundleBytes,
      publicAssetCount,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
