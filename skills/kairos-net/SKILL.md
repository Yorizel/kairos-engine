---
name: kairos-net
description: Build deterministic Co-op LAN and online multiplayer sessions in Kairos Engine using world.save()/world.restore(), makeNetHost, makeNetClient, serveLanRoom, makeDurableRoom (Cloudflare Durable Objects / Alchemy), and makeLobby with zero Three.js/PixiJS dependency.
---

# Kairos Net (Deterministic Co-op LAN & Online Cloudflare Durable Objects / Alchemy)

Run bit-identical multiplayer over Kairos's deterministic SoA `World` with **0 bytes of Three.js or PixiJS** and **zero cloud runtime lock-in**: the exact same `makeNetHost` + `NetSession` powers headless tests, `serveLanRoom` (`Bun.serve` LAN), and Cloudflare Durable Objects (`makeDurableRoom` + `makeLobby` via Alchemy).

## Subpath Map
- `kairos/protocol/net`: `NET_PROTOCOL_VERSION` (wire message types including ping/pong; `kairos/protocol/state` exports WorldState type)
- `kairos/net/host`: `makeNetHost` (with NetPeer, NetSession, and silent-peer timeout)
- `kairos/net/client`: `makeNetClient` (with RTT ping/pong measurement)
- `kairos/net/lan`: `serveLanRoom`
- `kairos/net/do`: `makeDurableRoom`
- `kairos/net/lobby`: `makeLobby`

## Core Rules
- **Shared `NetSession` in `sim/`:** define `join(world, controller)` (e.g. `spawnPrefab` + `possess`) and `leave(world, controller)` (e.g. `despawn`) once and pass the exact same module to Host and Clients. `applyTickBundle` automatically calls `possession.release(controller)` after `leave`, clearing held buttons, buffers, and axes identically on every peer!
- **Deterministic drop-in & resync (`world.save()` / `world.restore(state)`):** register any dynamic `CompiledProfile` via `PluginDef.profiles` (or `PrefabDef.profile`) so mid-match drop-in and automatic hash-mismatch resync restore bit-exact `StateHash`.
- **Client loop, RTT & keepalive:** call `client.advance((w) => { presenter.present(w.cues); presenter.presentEvents(w); })` so catch-up steps never skip presentation cues. Pass `nowMs: () => performance.now()` and call `client.ping()` each frame (automatically throttled to 1 in-flight / 1 Hz, expires after 5 s if dropped) — this both measures smoothed `client.rttMs` AND serves as the required keepalive for `makeDurableRoom` (which disconnects silent peers after 90 s with code `4008`).
- **Cloudflare Durable Objects + Alchemy (`alchemy.run.ts`):** wire one Worker with `Cloudflare.Worker("Game", { main: "./online/worker.ts", assets: { directory: "dist/web", runWorkerFirst: ["/api/*"] }, env: { ROOMS: Cloudflare.DurableObject("GameRoom"), LOBBY: Cloudflare.DurableObject("GameLobby") } })` inside `Alchemy.Stack(...)` (`@alchemy.run/cloudflare`, `alchemy`, `effect/Effect`). Keep `/touch` strictly internal (Worker-to-Lobby only), require `POST` + rate-limit `/api/create`, send analog intents only on change to stay well inside Cloudflare's free-tier request budget, and **NEVER run `alchemy deploy` to production without explicit owner approval — always validate locally first!**
- **ABSOLUTE CHROME BAN:** verify multiplayer deterministically in `bun test` (in-memory peers, `makeDurableRoom` hibernation + wake-up tests, and real `localhost` WebSocket via `serveLanRoom` on port `0`) — never open Chrome or Playwright.

```ts
import { makeNetClient } from "kairos/net/client";
import { makeNetHost, type NetPeer, type NetSession } from "kairos/net/host";
import { Transform } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";

const coopPlugin = Plugin.make({
  id: "coop_demo",
  prefabs: [{ id: "actor" }],
});

const session: NetSession = {
  join(world, ctrl): void {
    const ent = world.spawnPrefab("actor", { x: ctrl * 2, y: 0, z: 0 });
    world.possess(ctrl, ent);
  },
  leave(world, ctrl): void {
    const ent = world.intents.possession.entityOf(ctrl);
    if (ent !== 0 && world.isAlive(ent)) world.despawn(ent);
  },
};

export function verifyNetHeadless(): void {
  const hostWorld = makeWorld({ plugins: [coopPlugin], seed: 11 });
  const clientWorld = makeWorld({ plugins: [coopPlugin], seed: 11 });
  const host = makeNetHost({ world: hostWorld, session, build: "demo-1", hashEvery: 2 });

  const toHost: string[] = [];
  const toClient: string[] = [];
  const peer: NetPeer = { send: (d) => { toClient.push(d); }, close(): void {} };
  const client = makeNetClient({ world: clientWorld, session, build: "demo-1", send: (d) => { toHost.push(d); } });

  client.open();
  for (const m of toHost.splice(0)) host.receive(peer, m);
  host.step();
  host.step();
  for (const m of toClient.splice(0)) client.receive(m);
  client.advance();
  client.advance();

  if (clientWorld.snapshot().stateHash !== hostWorld.snapshot().stateHash) {
    throw new RangeError("Expected bit-identical StateHash between Host and Client");
  }
  if (!clientWorld.isRegistered(Transform)) throw new RangeError("Missing Transform");
  client.close();
  host.closeAll();
}
```

```ts
import { makeDurableRoom } from "kairos/net/do";
import type { NetSession } from "kairos/net/host";
import { makeLobby, type Lobby } from "kairos/net/lobby";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";

const MAX_PLAYERS = 4;
const onlinePlugin = Plugin.make({ id: "online_demo", prefabs: [{ id: "actor" }] });
const session: NetSession = {
  join(world, ctrl): void { world.possess(ctrl, world.spawnPrefab("actor", { x: ctrl, y: 0, z: 0 })); },
  leave(world, ctrl): void {
    const ent = world.intents.possession.entityOf(ctrl);
    if (ent !== 0 && world.isAlive(ent)) world.despawn(ent);
  },
};

interface WorkerStub { fetch(request: Request): Promise<Response> }
interface WorkerNamespace { getByName(name: string): WorkerStub }
interface WorkerEnv { readonly ROOMS: WorkerNamespace; readonly LOBBY: WorkerNamespace }
interface LobbyStorage { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> }

const lobbyUrl = (path: string): string => `https://lobby${path}`;
const openLobby = (saved?: unknown): Lobby => {
  const opts = { maxPlayers: MAX_PLAYERS, nowMs: () => Date.now(), randomU32: () => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0 };
  if (saved === undefined) return makeLobby(opts);
  try { return makeLobby({ ...opts, saved }); } catch { return makeLobby(opts); }
};

export const GameRoom = makeDurableRoom<WorkerEnv>({
  world: () => makeWorld({ plugins: [onlinePlugin], seed: 11 }),
  session,
  build: "demo-1",
  maxPeers: MAX_PLAYERS,
  onPeers: async (env, code, players) => {
    await env.LOBBY.getByName("main").fetch(new Request(lobbyUrl(`/touch?code=${code}&players=${String(players)}`), { method: "POST" }));
  },
  onError: (error) => { console.error(error); },
});

export class GameLobby {
  readonly #storage: LobbyStorage;
  #lobby: Lobby | undefined;

  constructor(state: { readonly storage: LobbyStorage }) { this.#storage = state.storage; }

  async fetch(request: Request): Promise<Response> {
    this.#lobby ??= openLobby(await this.#storage.get("lobby"));
    const lobby = this.#lobby;
    const { pathname, searchParams } = new URL(request.url);
    const code = searchParams.get("code") ?? "";
    if (pathname === "/list") return Response.json(lobby.listRooms());
    if (pathname === "/find") return Response.json(lobby.findRoom(code) ?? null);
    try {
      const reply = ((): unknown => {
        if (pathname === "/create") return lobby.createRoom({ name: searchParams.get("name") ?? "", open: searchParams.get("open") !== "0" });
        if (pathname === "/quick") return lobby.quickJoin() ?? null;
        lobby.touch(code, Number(searchParams.get("players")));
        return null;
      })();
      await this.#storage.put("lobby", lobby.save());
      return Response.json(reply);
    } catch (error: unknown) {
      return Response.json({ error: error instanceof Error ? error.message : "bad_request" }, { status: 400 });
    }
  }
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const lobby = env.LOBBY.getByName("main");
    if (pathname === "/api/list" && request.method === "GET") return lobby.fetch(new Request(lobbyUrl("/list")));
    if ((pathname === "/api/create" || pathname === "/api/quick") && request.method === "POST") {
      return lobby.fetch(new Request(lobbyUrl(`${pathname.slice(4)}${search}`), { method: "POST" }));
    }
    const code = pathname.startsWith("/api/room/") ? pathname.slice(10).toUpperCase() : "";
    const found: unknown = await (await lobby.fetch(new Request(lobbyUrl(`/find?code=${encodeURIComponent(code)}`)))).json();
    return found === null ? new Response(null, { status: 404 }) : env.ROOMS.getByName(code).fetch(request);
  },
};
export default worker;

export function verifyLobbyHeadless(): void {
  const clock = { ms: 0, bits: 0 };
  const lobby = makeLobby({ maxPlayers: 2, nowMs: () => clock.ms, randomU32: () => { clock.bits += 1; return clock.bits; } });
  const pub = lobby.createRoom({ name: "Open table" });
  const priv = lobby.createRoom({ name: "Friends", open: false });
  if (lobby.listRooms().length !== 1 || lobby.findRoom(priv.code.toLowerCase()) === undefined) {
    throw new RangeError("Private entries are found by code only");
  }
  if (lobby.quickJoin()?.code !== pub.code || lobby.quickJoin() === undefined || lobby.quickJoin() !== undefined) {
    throw new RangeError("Quick join must stop at maxPlayers");
  }
}
```
