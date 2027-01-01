# Roadmap da Kairos Engine (`v0.19.0` → `v1.0.0`)

## Estado Atual (`v0.19.0` — Redesign Full-ECS Limpo & Agnóstico)
- **55 → 10 entrypoints cristalinos** (`kairos/sim`, `kairos/client`, `kairos/sound`, `kairos/three`, `kairos/pixi`, `kairos/net`, `kairos/testing`, `kairos/testing/three`, `kairos/testing/pixi`, `kairos/app`) com `"sideEffects": false` e isolamento mecânico zero-leak.
- **Gramática única 100% agnóstica** (`defineX` dado puro | `makeX` objeto vivo | `verbo + coisa` função pura) e **zero nomes de fornecedor** em `src/`.
- **Full-ECS Data-Driven para jogos ultra grandes:**
  - `schedule` declarativo com grupos paralelos `[SYS_A, SYS_B]` (zero números de fase à mão).
  - `defineRoutine` + `uses` + `[Grants]` contravariante + `ViewFor<T>`.
  - Plugins compostos (`plugins`, `requires`, `onRestore`) e catálogos mescláveis (`defineCatalog` / `bindCatalog`).
  - `view.stats.base`, `commands.setStatBase` / `setModifiers`, `view.cue(id, at?)`, `makePresenter` extensível com `.cues` em 3D e 2D, `input.sample` com `repeat` determinístico.
  - `makeInstances` + `VisualAsset.instances` (multidões animadas em GPU via pose texture `RGBA32F` + `InstancedInterleavedBuffer` único) e `makeHeightfieldMesh.updateRegion`.
  - Testing Pro Toolkit (`assertSaveRoundTrip`, `assertFiniteWorld`, `profileSystems`, `makeTestWorld`, `runMatrix`).
  - `@kairos/oxlint` limpo (`prefer-const`, `strict: true` na engine, `kairos/no-client-world-write`, `no-content-id-in-system` em helpers de `src/plugins/**`).

## Critério para `v1.0.0` (Apenas com Ordem Explícita do Dono)
1. Jogos Main (`Pathless Heaven`, `BDO`, `Eastern Era`, `Kairos Studio`) migrados e verdes sobre `v0.19.x` com 0 shims.
2. Auditoria Zero-Base final (Claude Opus 5.6) sobre toda a superfície pública (`~95` valores) e orçamentos de performance WebGPU / PixiJS v8 validados em Dawn real.
3. Congelamento de contrato SemVer após autorização explícita do dono.
