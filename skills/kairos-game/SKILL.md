---
name: kairos-game
description: Build a genre-agnostic, deterministic Kairos Engine game (protocol, SoA ECS sim, declarative Plugin, Actions/Effects/Prefabs, Event, FSM, kairos.config.ts, tsrs + @kairos/oxlint gates). Use when creating or editing Kairos simulation code, plugins, components, systems, actions, prefabs, or game config.
---

# Kairos Game (`protocol` + `sim` + `cli`)

Kairos is a data-oriented SoA ECS + `effect@4.2.1` engine with **zero barrel `index.ts`** (explicit subpaths only), **zero adapters**, **zero default plugins**, **100% deterministic `sim/`** (Bun === Node bit-identical), and an **ABSOLUTE CHROME BAN** (never open Chrome, Playwright, or Puppeteer — verify with `bun test`, `kairos preview`, `kairos shot`, `kairos doctor`, and `kairos bench`).

## Subpath Map (use exact imports)
- `kairos/protocol/*`: `ids`, `math`, `phase`, `volume`, `intent`, `cue`, `snapshot` (0 runtime deps)
- `kairos/sim/*`: `columns`, `clock`, `spatial`, `tags`, `stats`, `effects`, `prefab`, `actions`, `intents`, `events`, `fsm`, `system`, `plugin`, `world`
- `kairos/cli/app`: `defineApp` for `kairos.config.ts` (`kairos dev`, `kairos build --target web`)

## Invariants & Mechanical Gates
1. **Type-checker:** always `effect-tsgo tsrs --noEmit` (**never `tsc`**).
2. **Linter:** `effect-tsgo oxlint --type-aware --deny-warnings` with `@kairos/oxlint` scoped via `.oxlintrc.json` `overrides[].files`:
   - Global: `no-var`, `kairos/no-let` (`let` only in `for (let i = ...)`), `kairos/no-string-column`, `kairos/no-discarded-lease`, `kairos/no-trivial-wrapper`, `kairos/system-top-level`, `kairos/no-alloc-in-system`, plus `typescript/consistent-type-assertions: never`, `no-non-null-assertion`, `no-explicit-any`.
   - `protocol/`: `kairos/no-nondeterministic-sim` (use `detSin`/`detCos`/`detAtan2`/`detHypot2` from `kairos/protocol/math` and `world.clock.stream("...")` instead of `Math.sin`/`Math.random`).
   - `sim/`: `kairos/no-nondeterministic-sim`, `kairos/no-module-state-in-sim`, `kairos/no-nonfinite-in-sim`, `kairos/no-effect-in-hot-loop`, `kairos/no-content-id-in-system`.
   - Optional strictness: `kairos/no-boxed-let`, `kairos/no-window-index`, `kairos/no-cue-branch`, `kairos/data-is-declarative`, `kairos/no-domain-jargon` (core only).
3. **1 synchronous `World`:** hot loop in `sim/` is pure synchronous code — zero `Effect`, `Fiber`, `Promise`, or per-tick allocations.
4. **Strict `owns` / `reads`:** every `System.define` declares disjoint `owns` and `reads` arrays of whole components, `FieldHandle`s, or `EventDef`s (`owns: [Transform, Motion]`, `reads: [Charge]`); use `ViewOf<typeof MySystem>` for typed helper signatures.
5. **Non-spatial data entities:** set `spatial: false` on `PrefabDef` for pure data entities (recipes, timers, singletons) so they spawn without `Transform` and stay out of `world.queryEntityContacts`.

## Declarative Plugin Pattern (`sim/`)

Define numeric SoA components (`Component.define` with `Col.*`), typed static tables (`Table.define` + `Table.entry`), typed SoA events (`Event.define`), declarative FSMs (`StateMachine.define`), declarative input rules (`inputs: { holds, axes }`), actions (`defineAction`), prefabs (`part()`), and top-level `System.define`:

```ts
import { lit } from "kairos/protocol/ids";
import { detAtan2 } from "kairos/protocol/math";
import { defineAction } from "kairos/sim/actions";
import { Col, Component, Transform } from "kairos/sim/columns";
import { Event } from "kairos/sim/events";
import { StateMachine } from "kairos/sim/fsm";
import { part } from "kairos/sim/prefab";
import { Plugin, Table } from "kairos/sim/plugin";
import { System, type ViewOf } from "kairos/sim/system";
import { makeWorld, type World } from "kairos/sim/world";

export const Motion = Component.define("Motion", { vx: Col.f64, vz: Col.f64, speed: Col.f64 });
export const Charge = Component.define("Charge", { value: Col.f64 });
export const DashEvent = Event.define("dash_event", { actor: Col.entity, speed: Col.f64 });

export const RunnerFsm = StateMachine.define({
  id: "runner",
  states: lit(["idle", "active"]),
  phase: 30,
  transitions: [{ from: "idle", to: "active", minTicks: 1, when: { all: ["actor"] } }],
});

export interface ArenaConfig {
  readonly halfExtent: number;
  readonly moveAxis: string;
}
export const ArenaTable = Table.define<ArenaConfig>("game.arena");

const MOVERS = lit({ all: [Transform, Motion] });

const DashAction = defineAction({
  id: "dash",
  duration: 10,
  gate: {
    none: ["locked"],
    fields: [{ field: Charge.fields.value, min: 1 }],
  },
  effects: [
    { op: "add", target: "source", field: Charge.fields.value, value: -1 },
    { op: "tag", target: "source", tag: "locked", ticks: 12 },
    { op: "cue", cueId: "dash.burst" },
  ],
  windows: [{ key: "active", fromTick: 1, toTick: 6 }],
});

function stepMovers(w: ViewOf<typeof MoveSystem>): void {
  const cfg = w.table(ArenaTable);
  const dt = w.clock.fixedDt;
  const tx = w.write(Transform.fields.x);
  const tz = w.write(Transform.fields.z);
  const tyaw = w.write(Transform.fields.yaw);
  const vx = w.read(Motion.fields.vx);
  const vz = w.read(Motion.fields.vz);
  const speed = w.read(Motion.fields.speed);
  const q = w.query(MOVERS);
  for (let i = 0; i < q.count; i += 1) {
    const s = q.slotAt(i);
    const dx = vx.get(s) * speed.get(s);
    const dz = vz.get(s) * speed.get(s);
    tx.set(s, Math.max(-cfg.halfExtent, Math.min(cfg.halfExtent, tx.get(s) + dx * dt)));
    tz.set(s, Math.max(-cfg.halfExtent, Math.min(cfg.halfExtent, tz.get(s) + dz * dt)));
    if (dx !== 0 || dz !== 0) {
      tyaw.set(s, detAtan2(dx, dz));
      w.emit(DashEvent, { actor: q.entityAt(i), speed: speed.get(s) });
    }
  }
}

export const MoveSystem = System.define({
  id: "game.move",
  phase: 20,
  owns: [Transform.fields.x, Transform.fields.z, Transform.fields.yaw, DashEvent],
  reads: [Motion],
  run(w) {
    stepMovers(w);
  },
});

export function createGameWorld(seed = 1): World {
  const world = makeWorld({
    seed,
    plugins: [
      Plugin.make({
        id: "game.core",
        tags: ["actor", "locked"],
        actions: [DashAction],
        events: [DashEvent],
        fsms: [RunnerFsm],
        inputs: { axes: [{ axisId: "move", x: Motion.fields.vx, y: Motion.fields.vz }] },
        prefabs: [
          {
            id: "runner",
            components: [
              part(Motion, { vx: 0, vz: 0, speed: 6 }),
              part(Charge, { value: 3 }),
              part(RunnerFsm.component, { state: RunnerFsm.state.idle, ticks: 0 }),
            ],
            tags: ["actor"],
          },
          {
            id: "rules_singleton",
            spatial: false, // omits Transform; excluded from queryEntityContacts
            components: [part(Charge, { value: 0 })],
          },
        ],
        tables: [Table.entry(ArenaTable, { halfExtent: 20, moveAxis: "move" })],
        components: [Motion, Charge],
        systems: [MoveSystem],
      }),
    ],
  });
  world.spawnPrefab("rules_singleton");
  world.spawnPrefab("runner", { x: 0, z: 0, parts: [part(Charge, { value: 5 })] });
  return world;
}
```

## App Config (`kairos.config.ts`)

`kairos dev` and `kairos build --target web` read the **default export** of `kairos.config.ts`:

```ts
import { defineApp } from "kairos/cli/app";

export default defineApp({
  title: "My Kairos Game",
  entry: "src/main.ts",
  lang: "en",
  port: 5173,
});
```

## Key API Details
- **Deferred structural changes inside systems:** use `w.commands.spawn(prefabId, opts)`, `w.commands.despawn(entity)`, `w.commands.addTag(entity, tag, { ticks })`, `w.commands.removeTag(entity, tag)`, `w.commands.attach`/`detach`. Flushed deterministically in canonical system-id order between phases.
- **Implied-safe timed tags:** `world.tags.ticksLeft(entity, tag)` returns the longest timed lease on `tag` or any child tag implying it (`tagEdges`); returns `0` if absent, permanent, or due on the next step (use `world.tags.has` for presence).
- **64 components max** per `World` (tracked via `(presenceLo, presenceHi)` bitmasks; `Transform` is always bit `0`).
- **Action gates:** `gate: { all?, any?, none?, fields?: [{ field, min?, max? }] }` validates both tags and numeric SoA columns before starting an action.
