// Pure backend-agnostic peer deduplication for Bun CLI commands (ZERO three/pixi imports).
// Resolves `three`, `three/*`, `pixi.js`, `pixi.js/*` against the consumer entry directory using ESM conditions without recursive re-entry!

import { dirname, resolve } from "node:path";
import { Predicate } from "effect";

const state: { installed: boolean; baseDir: string; busy: boolean } = {
  installed: false,
  baseDir: process.cwd(),
  busy: false,
};
const cache = new Map<string, string>();

export function installPeerDedupe(entryPath: string): void {
  const nextDir = dirname(resolve(entryPath));
  if (state.baseDir !== nextDir) {
    state.baseDir = nextDir;
    cache.clear();
  }
  if (state.installed) return;
  const bunObj: unknown = globalThis.Bun;
  if (!Predicate.isObject(bunObj) || typeof bunObj.plugin !== "function" || typeof bunObj.resolveSync !== "function") {
    return;
  }
  const resolveSync = bunObj.resolveSync.bind(bunObj);
  state.installed = true;
  bunObj.plugin({
    name: "kairos-peer-dedupe",
    setup(build: { onResolve(opts: { filter: RegExp }, cb: (args: { path: string }) => { path: string } | undefined): void }): void {
      build.onResolve({ filter: /^(three|pixi\.js)(\/.*)?$/u }, (args) => {
        if (state.busy) return undefined;
        const known = cache.get(args.path);
        if (known !== undefined) return { path: known };
        state.busy = true;
        try {
          const resolved: unknown = resolveSync(args.path, state.baseDir);
          if (typeof resolved === "string" && resolved.length > 0) {
            cache.set(args.path, resolved);
            return { path: resolved };
          }
          return undefined;
        } catch {
          return undefined;
        } finally {
          state.busy = false;
        }
      });
    },
  });
}
