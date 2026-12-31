# Kairos Engine — Design & Roadmap (POC v0.1 → M5)

## 1. Arquitetura Consolidada (Modelo `effect` de Subpaths, Zero Barrels)

`kairos` segue o layout do `effect@4.2.1` e `@alchemy.run/domain`: **um único pacote com subpaths explícitos apontando direto para cada arquivo** em `package.json` `exports` — **zero barrel `index.ts`**, **zero `adapters/`**, **zero script `arch-gate.ts`**.

```text
packages/
├── kairos/                  # pacote `kairos`
│   └── src/
│       ├── protocol/        # `kairos/protocol/*` — 0 deps runtime (lit, ids, phase, volume, intent, cue, snapshot)
│       ├── sim/             # `kairos/sim/*`      — 1 World síncrono (7 primitivas SoA) + Room Context.Service
│       └── testing/         # `kairos/testing/*`  — scenario, shuffle, invariant (TestClock, Random, Arbitrary)
└── oxlint/                  # pacote `@kairos/oxlint` — 5 regras ESTree puras `kairos/*`
```

### Invariantes Fundamentais
1. **100% Effect v4.2.1 & Alchemy Nativo:** importa `effect/*`, `@alchemy.run/domain` e `three/webgpu` diretamente. Para durabilidade/host, usa `Domain.Platform` do Alchemy com `Layer.provide(Domain.InMemory | DomainCloudflare.layerDurableObjects() | DomainRivet.layerDurableObjects() | DomainCluster.layerEntities())` — sem `HostLayer` nem `DurableBridge` custom.
2. **1 Único `World` Síncrono:** as 7 primitivas vivem num único `World` síncrono (`makeWorld` + `world.step()`, 0 alocações/tick). Na casca Effect existe apenas `Room` (`Context.Service` com `static readonly layer = Layer.effect(...)`) executando `Effect.sync(() => world.step())`.
3. **Soberania Tecnológica:** apenas `effect@4.2.1` (+ futuramente `three@0.188.0` WebGPU/TSL e `@alchemy.run/domain@2.0.0-beta.88`). Zero `three.quarks`, `three-plume`, `three-vat`, `rapier`, `fast-check`.
4. **Zero Vocabulário de Gênero no Núcleo** e **Zero `as` / Zero `any` / Zero `!` / Zero Mocks**.

---

## 2. As 7 Primitivas Irredutíveis (`kairos/sim/*`)

Todas coexistem no único `World` síncrono (`world.ts`), sem criar 7 `Context.Service`s:

| # | Primitiva | Arquivo(s) | Escopo Enxuto (POC v0.1) |
|---|---|---|---|
| 1 | **World (ECS SoA)** | `columns.ts`, `world.ts`, `plugin.ts`, `room.ts` | Colunas SoA (`Col.f32/f64/i32/u32/u16/u8/entity/vec3/bitset64/tag/sparse`), `Component.define` (schemas limitados + getters lazy `jsonSchema`/`arbitrary`), `DenseSlot` + views dinâmicas, `System.define` (`NoInfer<ValidateDisjoint<Owns, Reads>>`), `Plugin.make` declarativo em `makeWorld({ plugins })`, `WindowEventView`, `CueQueue` e `Room` (`Context.Service` c/ `Layer.sync`). |
| 2 | **SimClock** | `clock.ts` | `fixedDt` e `seed` imutáveis, `timeScale`, `RngStream` determinístico, `WakeHeap` `u32`. |
| 3 | **SpatialFrame** | `spatial.ts` | `SectorCoord` (512 m, 0-alloc inline), hierarquia achatada + `SocketId`, `queryContacts`/`queryShapeContacts` com `PhaseMask` obrigatório e scratch interno auto-expansível. |
| 4 | **TagSystem** | `tags.ts` | `TagGraph` DAG (via `effect/Graph.dfs`) compilado em bitsets, `RefTagSet` (`u16` ref-count + `TagLease` c/ geração), `TagQuery` opcional, `InteractionRule`. |
| 5 | **StatGraph** | `stats.ts` | DAG topológico (`effect/Graph.topo` + alcançabilidade real), pipeline unificado `Base+Local → Flat → Convert/Gain → Inc → More → Override/Clamp`, SoA indexado $O(V+E+|mods|)$ + `explain` com fontes reais e `convertOut`. |
| 6 | **ActionRuntime** | `actions.ts` | `ActionTable`, `ActionPatch`, `ActiveWindow [fromTick, toTick]` com `grantTags` auto-revogáveis e `blockedByTags`. |
| 7 | **IntentScheduler** | `intents.ts` | Fila global determinística `(tick, controller, seq)`, `SequenceGraph` ($O(1)$ `has`/`canFollow`/`nextOf`), `tickIntents` (analog/lineDrag/discrete), `possess(controller, entity)` $O(1)$. |

---

## 3. Regras `@kairos/oxlint` (5 Regras Ativas na POC v0.1)

Além dos built-ins Rust do `oxlint` (`typescript/consistent-type-assertions: never`, `typescript/no-non-null-assertion`, `typescript/no-explicit-any`, `import/no-cycle`):

1. `kairos/no-nondeterministic-sim` — proíbe `Math.random`, `Date.now`, `new Date`, `performance.now`, `crypto.randomUUID` em `sim/`.
2. `kairos/no-module-state-in-sim` — proíbe `let`/`var` mutável no top-level de `sim/`.
3. `kairos/no-nonfinite-in-sim` — proíbe `NaN` e `Infinity` em `sim/`.
4. `kairos/no-effect-in-hot-loop` — proíbe `Effect.gen`, `Effect.runSync`, `Effect.runPromise`, `Fiber`, `Schema.decode*` dentro de `tick`, `step`, `onFrame`, `run`.
5. `kairos/no-domain-jargon` — proíbe vocabulário de gênero de jogo (`skill`, `boss`, `hp`, `mana`, `qi`, `raid`, `hitstop`, `limb`, `sect`, `morale`, `crater`, `on_hit`, `on_cast`) em `protocol/` e `sim/`.

---

## 4. Roadmap

- **POC v0.1 (Atual — Parada Obrigatória para Auditoria):**
  - `packages/oxlint` (5 regras + testes reais).
  - `packages/kairos`: `protocol/*` + `sim/*` (1 `World` síncrono + `Room` Effect v4) + `testing/*` (`scenario`, `shuffle`, `invariant`, prova determinística `< 100 ms`).
- **v0.2 — Runtime Worker & Alchemy Durability:** transporte Worker (`effect/workers/*`), durabilidade em fatos raros via `Domain.Command` + host `Layer` do `@alchemy.run/domain`, `KernelPorts` TS puro, `.kcrash`.
- **v0.3 — Client WebGPU/TSL (Fatia 3B) & Devtools:**
  - `three/webgpu` (`WebGPURenderer`, `RenderPipeline`, 4 Uber-Shaders TSL, VFX, Anim, Camera, Audio, Input, HUD) + `McpServer` (14 tools) + `PerfGate`.
  - **Requisito obrigatório de VFX Flipbook (Fatia 3B):**
    - Pipeline offline **vídeo em fundo preto (câmera parada) → `FlipbookAsset` KTX2** (cor + alpha descontaminado + `lumaCurve` por quadro + `fps` + `groundPivot` + `worldSize` + `impactFrame` + `motionVecUri` opcional; caminho direto 100% CPU/AMD local por padrão; re-ângulo via Gaussian Splats 3D [Apache-2.0 `gsplat`/`Gaussian-Splat-Lite`] estritamente opcional).
    - Runtime (`VfxCue` sobre `CueBinding`): combina o miolo flipbook (`on_event` confirmado) com camadas ao vivo parametrizáveis (`tint`, `scale`, `durationScale`): malha/ribbon em socket (`on_window` corta no cancel), partículas/brasas soltas, `LightFlash` guiado por `lumaCurve` e marca no chão.
    - Preview com câmera de encontro amplo, 4 instâncias simultâneas, comparação lado a lado com vídeo de referência e tempo real do passe transparente via `GPUTimer`.
- **M2–M5 — Ecossistema de Plugins no Jogo & Plugin Market Aberto (zero plugins embutidos por padrão na engine; jogos criam seus plugins via `Plugin.make` e publicam os genéricos de forma independente), Asset Pipeline, Skills Verificadas, Studio, Shells, Z3 Proofs (Node) & Blood WASM SIMD128.**
