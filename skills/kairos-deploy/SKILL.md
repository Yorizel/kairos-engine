---
name: kairos-deploy
description: Deploy Kairos multiplayer rooms on Cloudflare Durable Objects + Alchemy (`alchemy.run.ts`) using `makeDurableRoom` + `makeRoomDirectory`, and ship native desktop binaries via ThreeRT with 1 single `effect/ui` HUD (Desktop DOM Overlay over native WebGPU + generic `passes` hook).
---

# Kairos Deploy — Cloudflare Durable Objects (Alchemy) & ThreeRT Native

Kairos Engine keeps cloud & native runtime tooling out of `packages/kairos/src/` — use these minimal deployment recipes in your game repository!

## Entrypoint Map
- `kairos/net`: `makeDurableRoom`, `makeRoomDirectory` — Cloudflare Durable Objects WebSocket Hibernation room & transport-agnostic room directory (`0` cloud runtime deps).
- `kairos/three`: `makeRenderer` — generic `passes?: ReadonlyArray<(renderer) => RenderPassHandle | void>` hook for native/hybrid RT acceleration passes.
- `kairos/client`: `SendIntent`, `sendIntentLayer`, `makeHudSurface` — single `effect/ui` HUD architecture.

## Recipe 1 — Online Co-op on Cloudflare Durable Objects + Alchemy (`alchemy.run.ts`)
1. Export your room class in `src/server/room.ts` using `makeDurableRoom({ world, session, build, onPeers, onError })` and a lobby Durable Object backed by `makeRoomDirectory`.
2. Declare the Worker + Durable Object bindings (`ROOM`, `LOBBY`) in `alchemy.run.ts` (Alchemy provisions Cloudflare Workers & DOs with zero Wrangler boilerplate).
3. Client connects over `wss://<worker>/room/<code6>` using `makeClient` (lockstep) OR `makeViewClient` + `stage.projectActors(...)` + `presenter.present(cues)` (**thin client bundle with zero `World`**, when `makeDurableRoom({ view: { project, events? } })` is configured); when all players disconnect, `makeDurableRoom` checkpoints `world.save()` into DO storage and hibernates at `$0` idle cost!

## Recipe 2 — Native Desktop via ThreeRT + 1 Single `effect/ui` HUD
1. **Never write a second HUD:** author **1 single HUD in `effect/ui`** wired through `SendIntent` / `sendIntentLayer(input, () => world.clock.tick)`. It runs identically in Browser WebGPU (`kairos build --target web`) AND inside ThreeRT's native Desktop DOM Overlay over native WebGPU!
2. **Optional native RT passes:** detect native runtime in your game's entry (`"ThreeRT" in globalThis`) and pass any native acceleration installers through `makeRenderer({ ..., passes: [...] })` (zero vendor coupling in `kairos/three`!).
3. **Optional Canvas2D HUD compositing:** if your game targets a strictly zero-DOM native build, pass `hud: makeHudSurface(...)` to `makeRenderer({ hud })` so Canvas2D/Skia composites post-tonemap inside the WebGPU `RenderPipeline`.

## Headless Durable Room + Directory Smoke Verification
```ts
import { makeDurableRoom, makeRoomDirectory, type DurableRoomSocket, type DurableRoomState, type NetSession } from "kairos/net";
import { makeWorld } from "kairos/sim";

const makeInMemorySocket = (): DurableRoomSocket => ({ readyState: 1, send() {}, close() {} });

export async function verifyDeployReady(): Promise<void> {
  const session: NetSession = { join() {}, leave() {} };
  const sockets: DurableRoomSocket[] = [];
  const store = new Map<string, unknown>();
  const state: DurableRoomState = {
    id: { name: "ROOM01" },
    acceptWebSocket: (s) => { sockets.push(s); },
    getWebSockets: () => sockets,
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => { store.set(k, v); },
      delete: async (k) => store.delete(k),
      setAlarm: async () => {},
    },
  };
  const RoomClass = makeDurableRoom({
    world: () => makeWorld({ seed: 1 }),
    session,
    build: "v0.20",
    onError: (err) => { throw err; },
    createPair: () => [makeInMemorySocket(), makeInMemorySocket()],
  });
  const room = new RoomClass(state, {});
  const res = await room.fetch({ headers: { get: (n) => (n.toLowerCase() === "upgrade" ? "websocket" : null) } });
  if (res.status !== 101) throw new Error("Expected WebSocket upgrade 101");

  const dir = makeRoomDirectory({ maxPlayers: 4, nowMs: () => 1000, randomU32: () => 0x12345678 });
  const entry = dir.createRoom({ name: "Deploy Test" });
  if (entry.code.length !== 6) throw new Error("Expected 6-char room code");
}
```
