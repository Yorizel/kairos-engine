---
name: kairos-net
description: Build deterministic Co-op LAN and online multiplayer sessions with `kairos/net` (`makeHost`, `makeClient`, `makeViewClient`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`) in lockstep OR seat-filtered authoritative view projection mode with zero Three.js or PixiJS dependency.
---

# Kairos Net — Deterministic LAN & Online Multiplayer (`kairos/net`)

## Entrypoint Map
- `kairos/net`: `NET_PROTOCOL_VERSION`, `makeHost`, `makeClient`, `makeViewClient`, `NetProjectionError`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`, `type ProjectWorldView` — transport-agnostic lockstep OR seat-filtered authoritative view sync (`0` Three.js, `0` PixiJS).

## Architecture
- **Lockstep mode (default, `view` omitted):** `makeHost` runs the authoritative `World`, stamps incoming client intents, broadcasts `bundle` messages, and periodically verifies post-step `StateHash`. `makeClient` applies `welcome` snapshots (`world.restore()`), advances lockstep bundles, measures RTT via `ping()`/`pong`, and auto-resyncs on hash drift.
- **Seat-filtered authoritative projection mode (`makeHost({ view: { project, events? } })` + `makeViewClient` → `makeStage.projectActors`):** for hidden-information & thin-client games (card hands/decks, RTS fog-of-war, MMO thin bundles with **ZERO `World` on the client**). `ProjectWorldView` exposes read-only `actions` (`activeAction`, `activeDef` deeply frozen, `activeGen`, `localTick`), `cues`, `events`, columns, stats, tags, and `entityOf`/`controllerOf`. The server sends each seat ONLY its filtered view & filtered events — **NEVER `world.save()`, `hash`, or other seats' intents**. Feed projected actors directly to `stage.projectActors(actors, alpha, dtOf)` in 3D or `stage.projectActors(actors, alpha)` in 2D, and projected `CueEmission[]` directly to `presenter.present(cues)`! Always validate intent targets inside the authoritative sim (monotonic `EntityId`s reveal spawn counts if exposed directly).
- **Same host runs everywhere:** locally via `serveRoom` (Bun WebSocket LAN), or online via `makeDurableRoom` + `makeRoomDirectory` (Cloudflare Durable Objects — see `kairos-deploy`; `NetProjectionError` never wipes saved DO Worlds).

## Headless Lockstep + Seat-Filtered Thin-Client Verification
```ts
import { Schema } from "effect";
import { makePresenter, type CueContext, type CueEmission } from "kairos/client";
import { makeClient, makeHost, makeRoomDirectory, makeViewClient, type NetPeer, type NetSession } from "kairos/net";
import { Col, defineComponent, definePlugin, entityId, makeWorld, simTick } from "kairos/sim";

export function verifyNetHeadless(): void {
  const Secret = defineComponent("secret", { code: Col.u32 });
  const makeNetW = () => makeWorld({ seed: 7, plugins: [definePlugin({ id: "sec", components: [Secret] })] });
  const session: NetSession = {
    join(world, controller) {
      const e = world.spawn();
      world.attach(e, Secret);
      const s = world.slotOf(e);
      if (s !== undefined) world.write(Secret.fields.code).set(s, controller * 1000 + 42);
      world.possess(controller, e);
    },
    leave(world, controller) {
      const e = world.intents.possession.entityOf(controller);
      if (e !== 0) world.despawn(e);
    },
  };

  // 1. Lockstep mode
  const hostWorld = makeNetW();
  const clientWorld = makeNetW();
  const host = makeHost({ world: hostWorld, session, build: "v0.20" });
  const clientBox: { cur?: ReturnType<typeof makeClient> } = {};
  const peer: NetPeer = { send: (data) => { clientBox.cur?.receive(data); }, close: () => {} };
  const client = makeClient({ world: clientWorld, session, build: "v0.20", send: (data) => { host.receive(peer, data); } });
  clientBox.cur = client;
  client.open();
  host.step();
  client.advance();
  if (clientWorld.stateHash() !== hostWorld.stateHash()) throw new Error("Host/client StateHash diverged");

  // 2. Seat-filtered authoritative view projection mode (thin client, zero hidden state leaks!)
  const ViewSchema = Schema.Struct({ seat: Schema.Finite, secret: Schema.Finite, activeAction: Schema.String });
  const viewHost = makeHost({
    world: makeNetW(),
    session,
    build: "v0.20",
    view: {
      project: (w, seat) => {
        const e = w.entityOf(seat);
        return { seat, secret: e === 0 ? 0 : w.get(e, Secret.fields.code), activeAction: e === 0 ? "" : (w.actions.activeAction(e) ?? "") };
      },
    },
  });
  const thinBox: { cur?: ReturnType<typeof makeViewClient<Schema.Schema.Type<typeof ViewSchema>>> } = {};
  const viewPeer: NetPeer = { send: (data) => { thinBox.cur?.receive(data); }, close: () => {} };
  const thin = makeViewClient({
    build: "v0.20",
    decodeView: Schema.decodeUnknownSync(ViewSchema),
    send: (data) => { viewHost.receive(viewPeer, data); },
  });
  thinBox.cur = thin;
  thin.open();
  viewHost.step();
  if (thin.status !== "ready" || thin.view?.secret !== 1042) throw new Error("Expected projected seat view");

  // Present projected CueEmission[] directly without a World
  let cueCount = 0;
  const presenter = makePresenter({
    handlers: { note: (_s: { readonly id: string }, _ctx: CueContext) => { cueCount += 1; } },
    cues: { "fx.ping": [{ kind: "note", id: "ok" }] },
  });
  const projectedCues: ReadonlyArray<CueEmission> = [
    { cueId: "fx.ping", trigger: "on_event", payload: { source: entityId(1), point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 }, key: "ping", tick: simTick(1) } },
  ];
  if (presenter.present(projectedCues) !== 1 || cueCount !== 1) throw new Error("Expected thin-client cue dispatch");

  let now = 1000;
  let rng = 0x1234_5678;
  const dir = makeRoomDirectory({
    maxPlayers: 4,
    nowMs: () => now,
    randomU32: () => { rng = (rng + 0x9e37_79b9) >>> 0; return rng; },
  });
  const room = dir.createRoom({ name: "Co-op 1", open: true });
  dir.touch(room.code, 1);
  now += 500;
  if (dir.findRoom(room.code)?.players !== 1) throw new Error("Expected 1 seated player in room directory");
}
```
