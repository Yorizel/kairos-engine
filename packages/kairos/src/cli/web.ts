// kairos/cli/web — Encapsulated Vite 8 dev server and web builder (zero temp files in game repo, zero parent fs.allow).

import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { build, createServer, searchForWorkspaceRoot, type Plugin as VitePlugin } from "vite";
import type { ResolvedAppConfig } from "./app.ts";

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function renderAppHtml(config: ResolvedAppConfig): string {
  const safeTitle = escapeHtml(config.title);
  const safeEntry = escapeHtml(config.entry);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle}</title>`,
    "  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b0d12;}canvas{display:block;width:100%;height:100%;}</style>",
    "</head>",
    "<body>",
    '  <div id="app"></div>',
    `  <script type="module" src="/${safeEntry}"></script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function makeVirtualHtmlPlugin(rootDir: string, config: ResolvedAppConfig): VitePlugin {
  const diskHtmlPath = join(rootDir, "index.html");
  const html = renderAppHtml(config);
  return {
    name: "kairos-virtual-html",
    resolveId(id: string): string | undefined {
      if (id === diskHtmlPath && !existsSync(diskHtmlPath)) return diskHtmlPath;
      return undefined;
    },
    load(id: string): string | undefined {
      if (id === diskHtmlPath && !existsSync(diskHtmlPath)) return html;
      return undefined;
    },
    configureServer(server): void {
      server.middlewares.use((req, res, next): void => {
        const rawUrl = req.url ?? "/";
        const pathname = rawUrl.split("?")[0] ?? "/";
        const isRoot = pathname === "/" || pathname === "/index.html";
        if (!isRoot || existsSync(diskHtmlPath)) {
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

export async function startWebDev(
  rootDir: string,
  config: ResolvedAppConfig,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const absRoot = resolve(rootDir);
  const server = await createServer({
    root: absRoot,
    configFile: false,
    resolve: { dedupe: ["three"] },
    server: {
      port: config.port,
      strictPort: false,
      fs: { allow: [searchForWorkspaceRoot(absRoot)] },
    },
    plugins: [makeVirtualHtmlPlugin(absRoot, config)],
  });
  await server.listen();
  const resolvedUrl = server.resolvedUrls?.local[0] ?? `http://localhost:${String(config.port)}/`;
  return {
    url: resolvedUrl,
    close: async () => {
      await server.close();
    },
  };
}

export async function buildWebTarget(rootDir: string, config: ResolvedAppConfig): Promise<string> {
  const absRoot = resolve(rootDir);
  const outDir = resolve(absRoot, config.outDir, "web");
  const relOut = relative(absRoot, outDir);
  if (relOut.startsWith("..") || relOut === "") {
    throw new RangeError(`outDir must remain inside project root: "${outDir}"`);
  }
  const htmlEntry = join(absRoot, "index.html");
  await build({
    root: absRoot,
    base: "./",
    configFile: false,
    logLevel: "error",
    resolve: { dedupe: ["three"] },
    plugins: [makeVirtualHtmlPlugin(absRoot, config)],
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: { input: htmlEntry },
    },
  });
  return outDir;
}
