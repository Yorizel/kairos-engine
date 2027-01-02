# Roadmap da Kairos Engine (`v0.20.1` → `v1.0.0`)

## Estado Atual (`v0.20.1` — Thin Client Bundle Zero-`World` Completo + `ReadonlyActionsView` + `SystemView` Lint Fix)
- **`ReadonlyActionsView` em `ProjectWorldView` (`kairos/sim`):** leitura segura e profundamente congelada (`Object.freeze`) da ação ativa (`activeAction`, `activeDef`, `activeGen`, `localTick`, `profileOf`, `compiledAction`) em `makeHost({ view })`.
- **Thin Client Bundle sem `World` (`kairos/three`, `kairos/pixi`, `kairos/client`):** `Stage.projectActors` (`StageActor`, reconciliação em 4 fases suportando trocas `A↔B` em capacidade 1, sockets/luzes independentes da ordem, `VisualAsset.instances` + `tint` + `capture()`), `Stage2d.projectActors` (`Stage2dActor` + `size` + `baseTint`), e `makePresenter.present(ReadonlyCueQueue | ReadonlyArray<CueEmission>)` — zero import runtime de `sim/world.ts` ou `net/_codec.ts` provado por `Bun.Transpiler.scanImports`.
- **`@kairos/oxlint@0.15.1`:** isenção precisa por identidade léxica de `ScopeVariable` para `SystemView`/`ViewFor` dentro de `defineSystem`/`defineRoutine` em `src/screen/**`, mantendo bloqueadas escritas diretas em `World`, `ReturnType<typeof makeWorld>` e `actions.advance/expire/recordWindowTarget`.

## Marco `v0.20.0` — Projeção Autoritativa por Assento, Cache Estrutural ECS, `SpriteAsset` Preguiçoso & Oxlint Scope-Aware
- **Projeção autoritativa por assento (`kairos/net`):** `makeHost({ view: { project, events? } })` + `makeViewClient` + `ProjectWorldView` read-only + `makeDurableRoom` preservando `WORLD_KEY` em `NetProjectionError` (zero vazamento de `world.save()`, `hash` ou dados secretos entre assentos).
- **Cache estrutural de `query()` e `single()` (`kairos/sim`):** cache por 4×u32 bitmasks e singleton versionado (`Float64Array`) em `_world_ecs.ts`, com invalidação automática em `spawn`/`despawn`/`attach`/`detach`/`restore` e `stateHash` bit-a-bit idêntico.
- **`SpriteAsset` declarativo & preguiçoso (`kairos/pixi`):** `SpriteSource = Texture | string | (() => Texture)`, `stage.warm(renderer?)` via `texture.initSource` e `stage.dispose()` com 0 avisos `[BindGroup]` do PixiJS v8.
- **`@kairos/oxlint` scope-aware (`kairos/no-client-world-write`):** rastreamento por escopo léxico (`sourceCode.getScope`) de variáveis/aliases/sub-fachadas `World`, cobertura padrão `src/client/**` + `src/screen(s)/**` (`.ts`/`.tsx`) e opções `clientFiles` + `restrictClientPlugins`.

## Base Consolidada (`v0.19.0` — Redesign Full-ECS Limpo & Agnóstico)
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
1. Jogos Main (`Pathless Heaven`, `BDO`, `Eastern Era`, `Kairos Studio`) migrados e verdes sobre `v0.20.x` com 0 shims.
2. Auditoria Zero-Base final (Claude Opus 5.6) sobre toda a superfície pública (`~95` valores) e orçamentos de performance WebGPU / PixiJS v8 validados em Dawn real.
3. Congelamento de contrato SemVer após autorização explícita do dono.
