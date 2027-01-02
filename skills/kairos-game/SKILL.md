---
name: kairos-game
description: Build a genre-agnostic, deterministic Full-ECS Kairos Engine game using `kairos/sim` (`defineComponent`, `defineRoutine`/`uses`/`ViewFor`, `defineSystem`, `schedule`, composite `definePlugin`, `defineCatalog`/`bindCatalog`, `setStatBase`/`setModifiers`, `view.cue`, `kairos/app`, and `@kairos/oxlint`).
---

# Kairos Game — Full-ECS Data-Driven Simulation (`kairos/sim`)

## Entrypoint Map
- `kairos/sim`: `defineComponent`, `defineEvent`, `defineStateMachine`, `defineRoutine`, `defineSystem`, `definePlugin`, `defineTable`, `bindTable`, `defineCatalog`, `bindCatalog`, `defineAction`, `defineActionPatch`, `compileProfile`, `definePrefab`, `part`, `makeWorld`, `Col`, `Transform`, `Visual`, `Attached`, `layer`, `ALL_LAYERS`, `lit`, `entityId`, `controllerId`, `simTick`, `seqNo`, `detSin`, `detCos`, `detAtan2`, `detHypot2`, `makeHeightfield`, `sampleHeight`, `decodeHeights16` — 100% deterministic SoA ECS (`0` Three.js, `0` PixiJS).
- `kairos/app`: `defineApp` — schema-validated `kairos.config.ts`.

## Core Full-ECS Rules
1. **Declarative `schedule` (no phase numbers):** pass `schedule: [SYS_A, [SYS_B, SYS_C], SYS_D]` to `makeWorld`. Sub-arrays declare parallel independence (verified against field/event read+write conflicts at assembly time and permuted by `shuffleSchedule`). Commands flush after every step; events live 1 full tick.
2. **Composable routines (`defineRoutine` + `uses` + `ViewFor`):** declare shared helpers once with `defineRoutine({ writes, reads }, (view, ...) => ...)` and list them in `uses: [...]` on `defineSystem` or nested routines. Contravariant `[Grants]` on `SystemView` enforces access statically and at runtime.
3. **Composable plugins & mergeable catalogs:** group domain plugins via `plugins: [...]` and `requires: [...]`. Multiple plugins contribute rows into shared catalogs via `defineCatalog<T>(id)` + `bindCatalog(KEY, rows)` (merged deterministically; duplicate keys throw). Use `onRestore` to rebuild derived caches after `world.restore()`.
4. **Deferred stats & direct cues:** read `view.stats.get(e, name)` / `view.stats.base(e, name)`, mutate via `view.commands.setStatBase(e, name, v)` and `view.commands.setModifiers(e, owner, mods)` (`owner >= 0`), and emit cues directly with `view.cue("fx.hit", { source, target })`.
5. **Cached ECS `query()` & `single()`:** `_world_ecs.ts` caches query slot arrays (keyed by 4×u32 bitmasks) and singleton slots per structural version (auto-invalidated on `spawn`/`despawn`/`attach`/`detach`/`restore`) with zero hot-loop allocations.
6. **Lint gates (`@kairos/oxlint`):** `prefer-const`, `kairos/no-nondeterministic-sim`, `kairos/no-module-state-in-sim`, `kairos/no-nonfinite-in-sim`, `kairos/no-effect-in-hot-loop`, `kairos/no-alloc-in-system`, `kairos/no-content-id-in-system`, `kairos/no-client-world-write` (scope-resolved across `src/client/**` & `src/screen(s)/**`), `kairos/system-top-level`.

## Minimal Full-ECS Simulation Example
```ts
import {
  ALL_LAYERS,
  Col,
  Transform,
  bindCatalog,
  defineCatalog,
  defineComponent,
  defineEvent,
  definePlugin,
  definePrefab,
  defineRoutine,
  defineSystem,
  lit,
  makeWorld,
  part,
  type EntityId,
  type ViewFor,
  type World,
} from "kairos/sim";

export const Velocity = defineComponent("vel", { vx: Col.f64, vz: Col.f64 });
export const Moved = defineEvent("moved", { entity: Col.entity, dist: Col.f64 });
export const ITEMS = defineCatalog<{ readonly speed: number }>("items");

const MOVERS = lit({ all: [Transform, Velocity] });

export const applyStep = defineRoutine(
  { writes: [Transform.fields.x, Transform.fields.z], reads: [Velocity] },
  (view, entity: EntityId, dt: number): number => {
    const slot = view.slotOf(entity);
    if (slot === undefined) return 0;
    const dx = view.read(Velocity.fields.vx).get(slot) * dt;
    const dz = view.read(Velocity.fields.vz).get(slot) * dt;
    const xs = view.write(Transform.fields.x);
    const zs = view.write(Transform.fields.z);
    xs.set(slot, xs.get(slot) + dx);
    zs.set(slot, zs.get(slot) + dz);
    return Math.sqrt(dx * dx + dz * dz);
  },
);

export function helperStep(view: ViewFor<typeof applyStep>, entity: EntityId): number {
  return applyStep(view, entity, view.clock.fixedDt);
}

export const MOVE_SYS = defineSystem({
  id: "sim.move",
  writes: [Moved],
  uses: [applyStep],
  run(view): void {
    const q = view.query(MOVERS);
    for (let i = 0; i < q.count; i += 1) {
      const ent = q.entityAt(i);
      const dist = helperStep(view, ent);
      if (dist > 0) view.emit(Moved, { entity: ent, dist });
    }
  },
});

export const CORE_PLUGIN = definePlugin({
  id: "core",
  components: [Velocity],
  events: [Moved],
  catalogs: [bindCatalog(ITEMS, { boots: { speed: 4 } })],
  prefabs: [
    definePrefab({
      id: "runner",
      layers: ALL_LAYERS,
      components: [part(Velocity, { vx: 2, vz: 0 })],
    }),
  ],
  systems: [MOVE_SYS],
});

export function createGameWorld(seed = 1): World {
  const w = makeWorld({ plugins: [CORE_PLUGIN], schedule: [MOVE_SYS], seed });
  w.spawnPrefab("runner", { x: 0, y: 0, z: 0 });
  w.spawnPrefab("runner", { x: 1, y: 0, z: 0 });
  return w;
}
```

## Minimal `kairos.config.ts`
```ts
import { defineApp } from "kairos/app";

export default defineApp({
  title: "My Kairos Game",
  entry: "src/client/main.ts",
});
```
