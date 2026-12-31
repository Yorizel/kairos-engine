# Kairos Engine

**Engine ECS data-oriented em TypeScript (`tsrs`), `effect@4.2.1` e Three.js WebGPU — 100% agnóstica de gênero.**
Zero adapters, zero barrel `index.ts`, zero codegen, zero plugins padrão embutidos.

## Pacotes

- `packages/kairos` (`kairos`) — subpaths explícitos em `package.json` `exports`:
  - `kairos/protocol/*` — tipos de protocolo e matemática determinística (`0` deps runtime).
  - `kairos/sim/*` — 1 único `World` síncrono SoA (`columns`, `world`, `clock`, `spatial`, `tags`, `stats`, `actions`, `intents`, `events`, `fsm`, `plugin`).
  - `kairos/client/*` — primitivas WebGPU agnósticas (`renderer`, `camera`, `input`, `scene`, `vfx`, `ui`, `fx-clock`).
  - `kairos/cli/*` — `kairos dev` e `kairos build --target web` (`kairos.config.ts`).
  - `kairos/testing/*` — `scenario`, `shuffle`, `invariant`.
- `packages/oxlint` (`@kairos/oxlint`) — regras ESTree `kairos/*` escopadas via `overrides.files`.

## Skills oficiais (`skills/`)

- [`skills/kairos-game/SKILL.md`](./skills/kairos-game/SKILL.md) — `protocol/*`, `sim/*`, `Plugin`, `Actions`/`Effects`/`Prefabs`, `Event`, `FSM`, `kairos.config.ts`, `tsrs` e `@kairos/oxlint`
- [`skills/kairos-client/SKILL.md`](./skills/kairos-client/SKILL.md) — WebGPU (`three/webgpu`), `makeStage`, `makeVfx`, `makeCameraStack`, `makeInputRouter`, `createFixedLoop` e `effect/ui` (`SendIntent`)
- [`skills/kairos-testing/SKILL.md`](./skills/kairos-testing/SKILL.md) — testes 100% headless (`runScenario`, `proveScheduleInvariance`, `checkWorldProperty`, `makeBot`, `auditScene`, `measureCameraJerk`, Three.js headless e `effect/ui` `HtmlPlay`)
- [`skills/kairos-look/SKILL.md`](./skills/kairos-look/SKILL.md) — iluminação (`makeLightRig`), Zero UI Slop, orçamento T480 e portão `preview → doctor → shot`
- [`skills/kairos-model/SKILL.md`](./skills/kairos-model/SKILL.md) — modelagem 3D declarativa (`buildModel`, bevel/lathe/extrude/tube/`mirror`, variação PBR procedural, `sockets` e `kairos preview`)
- [`skills/kairos-anim/SKILL.md`](./skills/kairos-anim/SKILL.md) — rigs e animações por poses-chave (`defineRig`, `defineClip`, 1 `SkinnedMesh` por superfície, `makeStage` e `kairos preview --clip`)
- [`skills/kairos-vfx/SKILL.md`](./skills/kairos-vfx/SKILL.md) — VFX em camadas (`makeVfx`, `ribbon`, decals `align: "normal"`, `forces`, `onEnd`, `vfx.warm`) + Sound Design procedural (`makeSoundBank`, `loop`, `renderSoundPcm`) e `kairos preview --cue`
- [`skills/kairos-2d/SKILL.md`](./skills/kairos-2d/SKILL.md) — backend 2D oficial sobre PixiJS v8 (`createKairos2dRenderer`, `makeStage2d`, `makeCamera2d`, `makeVfx2d`, `makeTilemap2d`) com 0 bytes de Three.js
- [`skills/kairos-net/SKILL.md`](./skills/kairos-net/SKILL.md) — Co-op LAN & Online determinístico (`world.save`/`restore`, `makeNetHost`, `makeNetClient` com RTT `ping`/`pong`, `serveLanRoom`, `makeDurableRoom` para Cloudflare Durable Objects / Alchemy e `makeLobby`)

## Documentos

- [`AGENTS.md`](./AGENTS.md) — constituição de engenharia e regras anti-bloat
- [`docs/DESIGN.md`](./docs/DESIGN.md) — estrutura e invariantes
- [`docs/COEVOLUTION_ROADMAP.md`](./docs/COEVOLUTION_ROADMAP.md) — plano único da v1 (5 fatias)

## Comandos

```sh
bun install          # Bun workspaces (isolated linker + catalog)
bun run check        # effect-tsgo tsrs + effect-tsgo oxlint --type-aware
bun run test         # Testes reais sem mocks
```

## License

[MIT](./LICENSE) © 2026 Manoel Neto
