# Kairos Engine — Design & Invariantes (`v0.20.0`)

Engine Full-ECS data-oriented em TypeScript (`tsrs`), `effect@4.2.1`, Three.js WebGPU (`three` como `peerDependency` opcional) e PixiJS v8 (`pixi.js` como `peerDependency` opcional), **100% agnóstica de gênero e de fornecedor**. **Zero plugins padrão na engine** — todo domínio de jogo vive em plugins declarativos do jogo.

## Os 10 Entrypoints (`packages/kairos/package.json`, `"sideEffects": false`)
1. `kairos/sim` — protocolo determinístico, `World` síncrono SoA (`defineComponent`, `defineEvent`, `defineStateMachine`, `defineRoutine`, `defineSystem`, `definePlugin`, `defineTable`/`bindTable`, `defineCatalog`/`bindCatalog`, `schedule` declarativo, `LayerMask`, `makeWorld`, `world.stateHash()`, `world.save()` compacto) e `Heightfield` puro (`makeHeightfield`, `sampleHeight`, `decodeHeights16`) — **0 Three, 0 Pixi**.
2. `kairos/client` — `makeInput` (com `repeat`), `makeFixedLoop`, `makeResolutionScaler`, `makeFxClock`, `makeHudSurface`, `makePresenter` extensível (`defineEventCue`), `SendIntent`/`sendIntentLayer` (`effect/ui`) — **0 Three, 0 Pixi**.
3. `kairos/sound` — `makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `renderSound`, `mixSoundTrack`, `inspectSound`, `encodeWav` — **0 Three, 0 Pixi**.
4. `kairos/three` — `makeRenderer` (WebGPU + gancho genérico `passes` + `autoResize`), `makeStage` (`.glb`, `VisualAsset.instances`, `.cues`), `makeInstances` (multidões animadas em GPU com pose texture `RGBA32F` + `livePoses` + `InstancedInterleavedBuffer` único), `makeCamera`/`syncCamera`, `makeLightRig`, `makeVfx` (`groundAt`, 64+ instâncias/draw), `makeHeightfieldMesh` (`updateRegion`), `makeVolumeOverlay`, `instanceStatic`, `makeTwoBoneIk`, `makeInertializer` — **Three, 0 Pixi**.
5. `kairos/pixi` — `makeRenderer`, `makeStage` (`SpriteSource` declarativo/preguiçoso, `warm()`, `.cues`, `dispose()` sem avisos `[BindGroup]`), `makeCamera` (`.cues`), `makeVfx` (`.cues`), `makeTilemap` (1-quad GPU), `makeRgbaTexture` — **Pixi, 0 Three**.
6. `kairos/net` — `makeHost` (lockstep ou `view: { project, events? }` por assento com `ProjectWorldView`), `makeClient`, `makeViewClient`, `NetProjectionError`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory` — **0 Three, 0 Pixi**.
7. `kairos/testing` — `runScenario`, `shuffleSchedule`, `proveScheduleInvariance`, `checkInvariants`, `assertFiniteWorld`, `assertSaveRoundTrip`, `profileSystems`, `makeTestWorld`, `runMatrix`, `makeBot`, `stepBots`, `measureCameraJerk`, `measurePoseJump` — **0 Three, 0 Pixi**.
8. `kairos/testing/three` — `auditScene`, `measureClipJoints` — **Three, 0 Pixi**.
9. `kairos/testing/pixi` — `auditScene` — **Pixi, 0 Three**.
10. `kairos/app` — `defineApp` (`kairos.config.ts`) — **0 Three, 0 Pixi**.

## Invariantes (Nunca Negociáveis)
1. **Determinismo bit-a-bit entre runtimes (`bun` === `node`):** mesma `seed` + mesmos `IntentEnvelope`s = mesmo `StateHash` sobre todo estado do `World` (provado por `assertSaveRoundTrip` e `proveScheduleInvariance`).
2. **Um só armazém ECS com acesso imposto em tipo e runtime:** `[Grants]` contravariante em `SystemView`, `defineRoutine` + `uses` + `ViewFor<T>`, e `schedule` declarativo (grupos paralelos `[A, B]` validados contra conflitos de leitura/escrita; zero números de fase à mão).
3. **Hot loop 100% puro (`sim/`):** zero `Effect`, `Fiber`, `Promise`, `Math` não-determinístico ou alocação por tick. Fora do hot-loop (`cli/`, `net/`, `testing/`, `client/ui`), uso idiomático de `effect@4.2.1` (`Graph`, `Schema`, `Arbitrary`, `Random`, `effect/cli`, `effect/ui`).
4. **Simulação desacoplada da tela e do áudio:** `World` nunca conhece DOM, câmera, áudio, `three` ou `pixi.js` (isolamento provado por teste mecânico no grafo de imports + `@kairos/oxlint` `no-client-world-write`).
5. **Zero vocabulário de gênero ou fornecedor em `src/`:** integrações externas (Blender 5.3.1, Talus 4.1, Cloudflare Durable Objects / Alchemy / ThreeRT) vivem em `skills/`, nunca em `packages/kairos/src/`.
6. **Banimento absoluto de Chrome/Playwright/Puppeteer:** 100% dos testes, previews, vídeos `.mp4` e benchmarks rodam em `bun test` + CLI Dawn nativo (`kairos preview`, `kairos doctor`, `kairos shot`, `kairos bench`).
