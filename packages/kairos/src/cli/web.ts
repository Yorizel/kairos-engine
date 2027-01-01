// kairos/cli/web — Encapsulated Vite 8 dev server and web builder (zero temp files in game repo, safe outDir guard, shared resolve dedupe).

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { build, createServer, searchForWorkspaceRoot, type Plugin as VitePlugin } from "vite";
import type { ResolvedAppConfig } from "./app.ts";

const BUILD_MARKER_FILE = ".kairos-build";
const SHARED_VITE_RESOLVE = { dedupe: ["three", "pixi.js", "effect"] };
export const DEV_OPTIMIZE_DEPS = {
  include: [
    "three/webgpu",
    "three/tsl",
    "three/addons/tsl/display/BloomNode.js",
    "three/addons/tsl/display/FXAANode.js",
    "three/addons/utils/SkeletonUtils.js",
  ],
};

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function renderAppHtml(config: ResolvedAppConfig): string {
  const safeTitle = escapeHtml(config.title);
  const safeEntry = escapeHtml(config.entry);
  const safeLang = escapeHtml(config.lang);
  return [
    "<!doctype html>",
    `<html lang="${safeLang}">`,
    "<head>",
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '  <link rel="icon" href="data:," />',
    `  <title>${safeTitle}</title>`,
    "  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b0d12;}body{isolation:isolate;}:where(#app){position:fixed;inset:0;margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;}:where(#app>*){pointer-events:auto;}:where(canvas){display:block;width:100%;height:100%;}:where(body>canvas){position:fixed;inset:0;z-index:-1;}</style>",
    "</head>",
    "<body>",
    '  <div id="app"></div>',
    `  <script type="module" src="/${safeEntry}"></script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function makeVirtualHtmlPlugin(rootDir: string, config: ResolvedAppConfig, forceVirtual = false): VitePlugin {
  const diskHtmlPath = join(rootDir, "index.html");
  const html = renderAppHtml(config);
  const useVirtual = (): boolean => forceVirtual || !existsSync(diskHtmlPath);
  return {
    name: "kairos-virtual-html",
    resolveId(id: string): string | undefined {
      if (id === diskHtmlPath && useVirtual()) return diskHtmlPath;
      return undefined;
    },
    load(id: string): string | undefined {
      if (id === diskHtmlPath && useVirtual()) return html;
      return undefined;
    },
    configureServer(server): void {
      server.middlewares.use((req, res, next): void => {
        const rawUrl = req.url ?? "/";
        const pathname = rawUrl.split("?")[0] ?? "/";
        const isRoot = pathname === "/" || pathname === "/index.html";
        if (!isRoot || !useVirtual()) {
          next();
          return;
        }
        void (async () => {
          try {
            const transformed = await server.transformIndexHtml(rawUrl, html);
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(transformed);
          } catch (error: unknown) {
            next(error);
          }
        })();
      });
    },
  };
}

const VIRTUAL_ENTRY_ID = "/@kairos-entry";
const RESOLVED_VIRTUAL_ENTRY = "\0kairos-entry";

function makeIsolatedEntryPlugin(absEntry: string): VitePlugin {
  const harnessPath = resolve(dirname(import.meta.filename), "_entry_harness.ts");
  const entryCode = [
    `import * as mod from ${JSON.stringify(absEntry)};`,
    `import { mountPreviewEntry } from ${JSON.stringify(harnessPath)};`,
    "void mountPreviewEntry(mod);",
    "",
  ].join("\n");
  return {
    name: "kairos-isolated-entry",
    resolveId(id: string): string | undefined {
      return id === VIRTUAL_ENTRY_ID ? RESOLVED_VIRTUAL_ENTRY : undefined;
    },
    load(id: string): string | undefined {
      return id === RESOLVED_VIRTUAL_ENTRY ? entryCode : undefined;
    },
  };
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const statOf = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

// Resolves symlinks on the existing part of a path that may not exist yet.
function realPathOf(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  if (statOf(path) !== undefined) throw new RangeError(`Dangling symlink: "${path}"`);
  return join(realPathOf(dirname(path)), basename(path));
}

function resolveOutDir(absRoot: string, config: ResolvedAppConfig): string {
  const root = realPathOf(absRoot);
  const entry = realPathOf(join(absRoot, config.entry));
  const entryDir = dirname(entry);
  const publicDir = realPathOf(join(absRoot, "public"));
  const outDir = join(absRoot, config.outDir, "web");
  for (const dir of [realPathOf(dirname(outDir)), realPathOf(outDir)]) {
    if (dir === root || !isWithin(root, dir)) throw new RangeError(`outDir must stay inside the project root: "${config.outDir}"`);
    if (isWithin(dir, entry) || (entryDir !== root && isWithin(entryDir, dir))) {
      throw new RangeError(`outDir overlaps the source directory of the entry: "${config.outDir}"`);
    }
    // Vite copies public/ into the output: an output inside it would copy itself forever.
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

// Empties the output only once the bundle compiled, and marks it before anything is written: a failed build keeps the last good one.
function makeOutDirPlugin(outDir: string): VitePlugin {
  return {
    name: "kairos-out-dir",
    renderStart: {
      order: "pre",
      handler(): void {
        rmSync(outDir, { recursive: true, force: true });
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, BUILD_MARKER_FILE), "");
      },
    },
  };
}

function hasResolvablePkg(absRoot: string, spec: string): boolean {
  try {
    createRequire(join(absRoot, "package.json")).resolve(spec);
    return true;
  } catch {
    return false;
  }
}

function buildOptimizeDeps(absRoot: string): { include: string[] } | undefined {
  const inc: string[] = [];
  if (hasResolvablePkg(absRoot, "three/webgpu")) inc.push(...DEV_OPTIMIZE_DEPS.include);
  if (hasResolvablePkg(absRoot, "pixi.js")) inc.push("pixi.js");
  return inc.length > 0 ? { include: inc } : undefined;
}

export async function startWebDev(
  rootDir: string,
  config: ResolvedAppConfig,
  opts?: { readonly isolatedEntry?: string },
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const absRoot = resolve(rootDir);
  const absEntry = opts?.isolatedEntry === undefined ? undefined : resolve(absRoot, opts.isolatedEntry);
  if (absEntry !== undefined && !existsSync(absEntry)) {
    throw new RangeError(`Isolated dev entry file not found: "${absEntry}"`);
  }
  const effectiveCfg: ResolvedAppConfig = absEntry === undefined ? config : { ...config, entry: "@kairos-entry" };
  const optDeps = buildOptimizeDeps(absRoot);
  const allowDirs = [searchForWorkspaceRoot(absRoot), resolve(dirname(import.meta.filename), "..")];
  if (absEntry !== undefined) allowDirs.push(dirname(absEntry));
  const plugins: VitePlugin[] = [makeVirtualHtmlPlugin(absRoot, effectiveCfg, absEntry !== undefined)];
  if (absEntry !== undefined) plugins.push(makeIsolatedEntryPlugin(absEntry));
  const server = await createServer({
    root: absRoot,
    configFile: false,
    resolve: SHARED_VITE_RESOLVE,
    ...(optDeps === undefined ? {} : { optimizeDeps: optDeps }),
    server: {
      port: effectiveCfg.port,
      strictPort: false,
      fs: { allow: allowDirs },
    },
    plugins,
  });
  try {
    await server.listen();
  } catch (error: unknown) {
    // The file watcher is already running and would keep the process alive.
    await server.close();
    throw error;
  }
  const resolvedUrl = server.resolvedUrls?.local[0] ?? `http://localhost:${String(config.port)}/`;
  return {
    url: resolvedUrl,
    close: () => server.close(),
  };
}

export async function buildWebTarget(rootDir: string, config: ResolvedAppConfig): Promise<string> {
  const absRoot = resolve(rootDir);
  const outDir = resolveOutDir(absRoot, config);
  await build({
    root: absRoot,
    base: "./",
    configFile: false,
    logLevel: "error",
    resolve: SHARED_VITE_RESOLVE,
    plugins: [makeVirtualHtmlPlugin(absRoot, config), makeOutDirPlugin(outDir)],
    build: { outDir, emptyOutDir: false, rolldownOptions: { input: join(absRoot, "index.html") } },
  });
  return outDir;
}
