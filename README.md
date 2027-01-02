# Kairos Engine

**Engine Full-ECS data-oriented em TypeScript (`tsrs`), `effect@4.2.1`, Three.js WebGPU (`kairos/three`) e PixiJS v8 (`kairos/pixi`) — 100% agnóstica de gênero e de fornecedor.**
Zero adapters, zero codegen, zero plugins padrão embutidos, 10 entrypoints cristalinos.

## Os 10 Entrypoints (`packages/kairos`)

- `kairos/sim` — protocolo determinístico, 1 único `World` síncrono SoA (`schedule`, `defineRoutine`/`uses`/`[Grants]`, plugins compostos & `defineCatalog`, ações/efeitos/tags/stats/FSM/eventos) e `Heightfield` puro (**0 Three, 0 Pixi**).
- `kairos/client` — `makeInput` (`repeat`), `makeFixedLoop`, `makeResolutionScaler`, `makeFxClock`, `makeHudSurface`, `makePresenter`, `effect/ui` `SendIntent` (**0 Three, 0 Pixi**).
- `kairos/sound` — Sound Engine híbrida (`makeSoundBank`, `makeSoundStage`, `makeSoundRecorder`, `renderSound`, `mixSoundTrack`, `inspectSound`, `encodeWav`) (**0 Three, 0 Pixi**).
- `kairos/three` — cliente 3D WebGPU (`makeRenderer`, `makeStage`, `makeInstances`, `makeCamera`/`syncCamera`, `makeLightRig`, `makeVfx`, `makeHeightfieldMesh`, `makeVolumeOverlay`, `makeTwoBoneIk`, `makeInertializer`) (**Three, 0 Pixi**).
- `kairos/pixi` — cliente 2D PixiJS v8 (`makeRenderer`, `makeStage` com `SpriteSource` declarativo/preguiçoso + `warm()`, `makeCamera`, `makeVfx`, `makeTilemap`, `makeRgbaTexture`) (**Pixi, 0 Three**).
- `kairos/net` — Co-op LAN & Online determinístico (`makeHost` com projeção autoritativa `view`, `makeClient`, `makeViewClient`, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`) (**0 Three, 0 Pixi**).
- `kairos/testing` — suite headless (`runScenario`, `shuffleSchedule`, `proveScheduleInvariance`, `checkInvariants`, `assertFiniteWorld`, `assertSaveRoundTrip`, `profileSystems`, `makeTestWorld`, `runMatrix`, `makeBot`, `measureCameraJerk`, `measurePoseJump`) (**0 Three, 0 Pixi**).
- `kairos/testing/three` — `auditScene`, `measureClipJoints` (**Three, 0 Pixi**).
- `kairos/testing/pixi` — `auditScene` (**Pixi, 0 Three**).
- `kairos/app` — `defineApp` (`kairos.config.ts`) (**0 Three, 0 Pixi**).
- `@kairos/oxlint` — regras ESTree `kairos/*` (`prefer-const`, `no-client-world-write`, `no-alloc-in-system`, `no-content-id-in-system`, isolamento das 10 entradas).

## Skills oficiais (`skills/`)

- [`skills/kairos-game/SKILL.md`](./skills/kairos-game/SKILL.md) — `kairos/sim`, `schedule`, `defineRoutine`/`uses`/`ViewFor`, plugins compostos & `defineCatalog`, ações/stats/eventos/FSM e `@kairos/oxlint`
- [`skills/kairos-client/SKILL.md`](./skills/kairos-client/SKILL.md) — `kairos/client` + `kairos/three` (`makeRenderer`, `makeStage`, `makeInstances`, `makeCamera`, `makeInput`, `makePresenter`, `effect/ui` `SendIntent`, `makeTwoBoneIk`)
- [`skills/kairos-testing/SKILL.md`](./skills/kairos-testing/SKILL.md) — `kairos/testing` + `kairos/testing/three` + `kairos/testing/pixi` (`assertSaveRoundTrip`, `assertFiniteWorld`, `profileSystems`, `makeTestWorld`, `runMatrix`, `proveScheduleInvariance`, `makeBot`, `auditScene`)
- [`skills/kairos-look/SKILL.md`](./skills/kairos-look/SKILL.md) — iluminação (`makeLightRig`), Zero UI Slop, orçamento T480 e CLI Dawn nativo (`preview`, `doctor`, `shot`, `bench`, `inspect`)
- [`skills/kairos-vfx/SKILL.md`](./skills/kairos-vfx/SKILL.md) — `makeVfx` (`groundAt`, ribbons, 64+ instâncias/draw) + `kairos/sound` (`makeSoundBank`, `makeSoundStage`, `renderSound`, `inspectSound`)
- [`skills/kairos-2d/SKILL.md`](./skills/kairos-2d/SKILL.md) — `kairos/pixi` (`makeRenderer`, `makeStage`, `makeCamera`, `makeVfx`, `makeTilemap`, `makeRgbaTexture`, `.cues` no `makePresenter`) com 0 bytes de Three.js
- [`skills/kairos-net/SKILL.md`](./skills/kairos-net/SKILL.md) — `kairos/net` (`makeHost`, `makeClient`, `makeViewClient`, projeção autoritativa por assento, `serveRoom`, `makeDurableRoom`, `makeRoomDirectory`)
- [`skills/kairos-blender/SKILL.md`](./skills/kairos-blender/SKILL.md) — integração Blender 5.3.1 (`rust-blender-mcp`) + `nano-banana` WebP ≤1024: modelagem, UV, rig, animação, VFX (slash/flipbook/Geometry Nodes/bake) → `.glb` → `makeStage` / `makeInstances`
- [`skills/kairos-talus/SKILL.md`](./skills/kairos-talus/SKILL.md) — terrenos 16-bit do Talus 4.1 (`nullscape.cli`) + terreno procedural via `makeHeightfield` + `makeHeightfieldMesh` (`updateRegion`)
- [`skills/kairos-deploy/SKILL.md`](./skills/kairos-deploy/SKILL.md) — deploy multiplayer em Cloudflare Durable Objects + Alchemy (`alchemy.run.ts`) e empacotamento nativo ThreeRT com 1 única HUD `effect/ui`

## Documentos

- [`AGENTS.md`](./AGENTS.md) — constituição de engenharia e regras anti-bloat
- [`docs/DESIGN.md`](./docs/DESIGN.md) — os 10 entrypoints e invariantes
- [`docs/COEVOLUTION_ROADMAP.md`](./docs/COEVOLUTION_ROADMAP.md) — roadmap `v0.20.0 → v1.0.0`

## Comandos

```sh
bun install          # Bun workspaces (isolated linker + catalog)
bun run check        # effect-tsgo tsrs + effect-tsgo oxlint --type-aware
bun run test         # Testes reais sem mocks (0 Chrome)
```

## License

[MIT](./LICENSE) © 2026 Manoel Neto
