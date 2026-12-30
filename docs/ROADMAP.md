# Kairos Engine — Roadmap (POC Pedaço por Pedaço → M5)

A construção avança em pedaços pequenos, cada um 100% verde em `tsrs` + `oxlint` + `bun test` e auditado em revisão adversarial cruzada **Neon ↔ Helium** antes de abrir o próximo.

---

## POC Fase 1 (Atual — Parada Obrigatória após Pedaço 2)

- **Pedaço 0 — Docs Enxutos:** `AGENTS.md`, `README.md`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`.
- **Pedaço 1 — Ossatura + `@kairos/oxlint-plugin` + `@kairos/protocol`:**
  - `package.json` (`workspaces` + `catalog`), `bunfig.toml` (`linker = "isolated"`), `tsconfig.base.json`, `.oxlintrc.json`.
  - `@kairos/oxlint-plugin`: regras `kairos/*` essenciais em ESTree puro + testes reais.
  - `@kairos/protocol`: `lit.ts`, `ids.ts`, `phase.ts`, `volume.ts`, `intent.ts`, `cue.ts`, `snapshot.ts` (0 deps runtime, 0 `as`/`any`/`!`) + testes reais.
- **Pedaço 2 — `@kairos/sim` + `@kairos/testing` Mínimo:**
  - `@kairos/sim`: 7 primitivas enxutas (`columns.ts`, `component.ts`, `world.ts`, `clock.ts`, `spatial.ts`, `tags.ts`, `stats.ts`, `actions.ts`, `intents.ts`, `system.ts`, `plugin.ts`), 100% Effect v4.2.1 nativo na casca, TS síncrono SoA 0 alloc/tick no loop quente.
  - `@kairos/testing`: `scenario.ts`, `shuffle.ts`, `invariant.ts` (`TestClock.layer()`, `Random.withSeed`, `Arbitrary.checkEffect`) provando cenário POC determinístico ponta a ponta em `< 100 ms` + testes reais de `Plugin.make` e `PluginRegistry`.

---

## Próximos Pedaços (Pós-Revisão da POC Fase 1)

- **Pedaço 3 — `@kairos/platform`:** `HostLayer` (`HeadlessInMemoryLayer`, `WebWorkerLayer`, `CloudflareDoLayer`, `ClusterRoomLayer`), transporte Worker ping-pong `Transferable`/`SharedMemory`, `RoomRuntime`/`RoomLifecycle` LRU, `AuthoritativeLeaseContext`, `DurableBridge` (`@alchemy.run/domain`), `KernelPorts` TS puro, `TickRecorder` + `.kcrash`.
- **Pedaço 4 — `@kairos/client`:** `three/webgpu` (`WebGPURenderer`, `RenderPipeline`, 4 Uber-Shaders TSL, `BundleGroup`, `InstancedMesh`, `CameraOrigin` + Reversed-Z, `TelegraphOverlay` SDF, `WorldOverlayPool` GPU, `LayeredVfxRuntime`, `AnimLayerStack`, `CameraLayerStack`, `AudioGraph`, `InputContextStack`, `HudBridge`, `SequencePlayer`, drivers headless).
- **Pedaço 5 — `@kairos/devtools` + `@kairos/cli` + `@kairos/perf`:** 14 tools MCP fechadas (`McpServer` SEP-2640), CLI `kairos`, `GPUTimer` ADT, `PerfGate` (prova tripla).

---

## Marcos Posteriores (M2–M5)

- **M2 — Plugins Wave 1 & 2 + Asset Pipeline + Skills Verificadas:**
  - Wave 1 (6 plugins, 0 cross-import): `kcc`, `combat` (+ `projectiles`), `nav`, `ai` (+ `crowd-tactics`), `director`, `progression`.
  - Wave 2: `anatomy`, `inventory` (+ `CraftPlay`).
  - `@kairos/asset-pipeline` (Meshopt, KTX2, LOD, VAT, Asset Gate, régua RGBA) + `@kairos/skills` + `tools/skills-verify`.
- **M3 — Mundo Aberto, Studio & Shells:** Plugins Wave 3 (`terrain`, `environment`, `vehicles`, `narrative`, `cartography`), `WorldPartition` (Halo + `HandoffGate` ±5 m), `@kairos/studio` (6 Workspaces, 0 KB prod), `shells/*`.
- **M4 — Escala MMO, Durabilidade 2PC & Provas Z3:** Plugins Wave 4 (`workforce`, `social`, `economy`), `CloudflareDoLayer`/`ClusterRoomLayer`, provas Z3 via `@alchemy.run/domain/Prove` (Node).
- **M5 — Topologia Física, Turn-Bubble & Kernels Blood WASM:** Plugins Wave 5 (`topology`, `turn-bubble`), `@kairos/wasm-blood` SIMD128 (`@budget(max_heap_allocs: 0)`) plugado em `KernelPorts` com supervisor de fallback TS.
