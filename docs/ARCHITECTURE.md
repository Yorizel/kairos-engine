# Kairos Engine — Arquitetura (Design v1.0)

## 1. Filosofia: Effect v4 Nativo, SoA Puro no Tick, Zero Wrappers

A Kairos Engine é construída **diretamente** sobre `effect@4.2.1` na camada de composição, serviços, schemas, erros tipados, grafos, testes e durabilidade — e **TypeScript síncrono Structure-of-Arrays (SoA)** puro dentro do loop quente de simulação (20–60 Hz, 0 alocações/tick).

- **NÃO existe pasta `adapters/` nem `effect-adapters/`** em lugar nenhum do monorepo. Todo módulo importa `effect/*` e `three/webgpu` diretamente.
- **NÃO existe codegen** (`*.gen.ts` proibido).
- **NÃO existem pacotes vazios ou especulativos:** cada pacote só entra no monorepo no momento em que recebe implementação real e testada.

---

## 2. Topologia e DAG Estrito

```text
@kairos/protocol          (0 deps runtime; branded IDs sem `as`, PhaseMask, SpatialVolume, Intent, CueBinding, ReadonlySnapshot, lit)
   ▲
   ├── @kairos/sim        (deps: protocol, effect; lib: ["ES2023"], types: []; 7 primitivas SoA + Plugin.make/PluginRegistry)
   │      ▲
   │      ├── @kairos/testing    (deps: protocol, sim, effect; Scenario, ScheduleShuffle, Invariant, TestClock, Random, Arbitrary)
   │      ├── @kairos/platform   [próxima etapa] (HostLayer, RoomRuntime, Worker, AuthoritativeLeaseContext, DurableBridge, KernelPorts TS)
   │      ├── @kairos/devtools   [próxima etapa] (14 tools fechadas, McpServer SEP-2640, CLI)
   │      └── @kairos/plugin-*   [M2+] (18 plugins oficiais, ZERO cross-import)
   │
   └── @kairos/client     [próxima etapa] (deps: protocol, effect, three; PROIBIDO importar @kairos/sim)

@kairos/oxlint-plugin     (regras ESTree puras `kairos/*`, zero TypeChecker; ciclos via `import/no-cycle` nativo; fronteiras via Bun Isolated Linker + `exports`)
```

---

## 3. Os 4 Eixos de Agnosticismo

1. **Gênero:** zero vocabulário de jogo no núcleo (`skill`, `boss`, `hp`, `mana`, `qi`, `raid`, `hitstop`, `limb`, `sect`, `morale`, `crater`, `on_hit`, `on_cast` proibidos por lint).
2. **Cloud / Host:** `Layer` plugável (`HeadlessInMemoryLayer`, `WebWorkerLayer`, `CloudflareDoLayer`, `ClusterRoomLayer`).
3. **Hardware:** WebGPU-first (AMD, NVIDIA, Apple; Web, Steam, Mobile).
4. **Arte / IA:** engine consome apenas glTF/GLB + Meshopt + KTX2 + Audio + JSON/TS; fluxos de IA vivem em Skills.

---

## 4. As 7 Primitivas Irredutíveis (`@kairos/sim`)

| # | Primitiva | Arquivo | Responsabilidade |
|---|---|---|---|
| 1 | **World (ECS SoA)** | `columns.ts`, `component.ts`, `world.ts`, `system.ts`, `plugin.ts` | Colunas tipadas (`Col.f32/f64/i32/u32/u16/u8/entity/vec3/bitset64/tag/sparse`), `Component.define` com getters lazy (`jsonSchema`, `differ`, `arbitrary`), `DenseSlot` + `ChunkView` (`ReadonlyNumericColumn`/`WriteNumericColumn`), `System.define` com `NoInfer<ValidateDisjoint<Owns, Reads>>`, `Plugin.make` + `PluginRegistry` (`Layer` Effect v4), `RelationStore`, `ExclusiveLease`, `PhaseBoundaryPolicy`, `TickEvents`, `Outbox`. |
| 2 | **SimClock** | `clock.ts` | `fixedDt` imutável, `timeScale`/TiDi, `RngStream` determinístico, `WakeHeap` (timers + SimLOD). |
| 3 | **SpatialFrame** | `spatial.ts` | `SectorCoord` (Floating-Origin 512 m), `FrameHierarchy` parent-relative + `SocketId`, queries sobre `SpatialVolume` com `PhaseMask` obrigatório, `RewindLog` opt-in (32 B/entidade). |
| 4 | **TagSystem** | `tags.ts` | `TagGraph` DAG compilado em bitsets, `RefTagSet` (`u16` ref-count + `TagLease`), `TagQuery`, `InteractionRule`. |
| 5 | **StatGraph** | `stats.ts` | DAG topológico via `effect/Graph.topo`, pipeline fixo (`Base+Local → Flat → Gain/Convert c/ oversubscription → Sum(Inc) → Prod(More) → Override/Clamp`), leitura quente SoA + `explain(entity, stat, topN)` frio. |
| 6 | **ActionRuntime** | `actions.ts` | `ActionGraph`, `ActionPatch`, `Timeline` com `ActiveWindow [fromTick, toTick]` (auto-cleanup garantido em cancel/interrupção), helpers `defineAction`/`definePatch`/`defineReaction`/`defineRecipe`. |
| 7 | **IntentScheduler** | `intents.ts` | `IntentBuffer` determinístico, `SequenceGraph`, `LaneScheduler`, `possess(controller, entity)` $O(1)$. |

---

## 5. Camadas de Verificação Mecânica

1. **`tsrs` (TS 7.1):** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
2. **`oxlint` + `@kairos/oxlint-plugin`:** built-ins (`consistent-type-assertions: never`, `no-non-null-assertion`, `no-explicit-any`, `import/no-cycle`) + regras `kairos/*` em ESTree puro (zero TypeChecker).
3. **Bun Isolated Linker + `package.json` `exports`:** fronteiras estritas entre pacotes sem script extra.
4. **`@kairos/testing`:** testes reais sem mocks com `Scenario`, `ScheduleShuffle`, `Invariant` (`assertFiniteColumns`), `TestClock.layer()`, `Random.withSeed`, `Arbitrary.checkEffect`.
