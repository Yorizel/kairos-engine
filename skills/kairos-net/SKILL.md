---
name: kairos-net
description: Build deterministic Co-op LAN and transport-agnostic multiplayer sessions in Kairos Engine using world.save()/world.restore(), makeNetHost, makeNetClient, and serveLanRoom (ready for Bun.serve LAN and Cloudflare Durable Objects / Alchemy with zero Three.js/PixiJS dependency).
---

# Kairos Net (Deterministic Co-op LAN & Alchemy-Ready Multiplayer)

Run bit-identical multiplayer over Kairos's deterministic SoA `World` with **0 bytes of Three.js or PixiJS** and **zero runtime lock-in**: the exact same `makeNetHost` + `NetSession` runs in headless memory tests, `serveLanRoom` (`Bun.serve` LAN), and Cloudflare Durable Objects (via Alchemy).

## Subpath Map
- `kairos/protocol/net`: `NET_PROTOCOL_VERSION` (wire message types; `kairos/protocol/state` exports WorldState type)
- `kairos/net/host`: `makeNetHost` (with NetPeer & NetSession interfaces)
- `kairos/net/client`: `makeNetClient`
- `kairos/net/lan`: `serveLanRoom`

## Core Rules
- **Shared `NetSession` in `sim/`:** define `join(world, controller)` (e.g. `spawnPrefab` + `possess`) and `leave(world, controller)` (e.g. `despawn`) once and pass the exact same module to Host and Clients. `applyTickBundle` automatically calls `possession.release(controller)` after `leave`, clearing held buttons, buffers, and axes identically on every peer!
- **Deterministic drop-in & resync (`world.save()` / `world.restore(state)`):** register any dynamic `CompiledProfile` via `PluginDef.profiles` (or `PrefabDef.profile`) so mid-match drop-in and automatic hash-mismatch resync restore bit-exact `StateHash`.
- **Client loop:** call `client.advance((w) => { presenter.present(w.cues); presenter.presentEvents(w); })` — consume `world.cues` inside `afterStep` after EVERY stepped tick so catch-up steps never skip presentation cues.
- **Cloudflare Durable Objects / Alchemy ready:** `NetPeer` (`{ send(data: string): void; close(code?: number, reason?: string): void }`) matches DO WebSockets structurally; run a tick interval while `!host.idle` (drains all pending leaves before pausing!), then persist `world.save()` to allow DO hibernation without ghost entities.
- **ABSOLUTE CHROME BAN:** verify multiplayer deterministically in `bun test` (in-memory peers + real `localhost` WebSocket via `serveLanRoom` on port `0`) — never open Chrome or Playwright.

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
