# Kairos Engine — Design & Invariantes

Engine ECS data-oriented em TypeScript (`tsrs`), `effect@4.2.1`, Three.js WebGPU (`three` como `peerDependency` opcional) e PixiJS v8 (`pixi.js` como `peerDependency` opcional), 100% agnóstica de gênero. **Dependências:** `effect`, `vite` (CLI), `three` / `pixi.js` (`peerDependencies` opcionais com isolamento zero-leak). **Zero plugins padrão na engine** — todo domínio de jogo vive em plugins do jogo.

## Estrutura
- `packages/kairos/src/protocol/*` — tipos e matemática determinística (`0` deps runtime).
- `packages/kairos/src/sim/*` — 1 único `World` síncrono SoA (`columns`, `world`, `clock`, `spatial`, `tags`, `stats`, `actions`, `events`, `fsm`, `plugin`).
- `packages/kairos/src/client/*` — primitivas WebGPU 3D & compartilhadas (`renderer`, `light`, `camera`, `input`, `scene`, `cues`, `model`, `anim`, `vfx`, `sound` Sound Engine v2 Híbrida + `makeSoundStage`, `ui`, `fx-clock`).
- `packages/kairos/src/client-2d/*` — backend 2D oficial sobre PixiJS v8 (`renderer`, `stage`, `vfx`, `tilemap`) com 0 bytes de `three`.
- `packages/kairos/src/sim/terrain.ts` — heightfields 16-bit determinísticos compatíveis com **Talus 4.1** (`loadTalusHeightfield`, drenagem Priority-Flood, consulta exata no triângulo `nwSe` `sampleTerrain`/`sampleHeight`/`sampleNormal`/`sampleSlope`/`sampleRiver`, 0 deps de Three/Pixi).
- `packages/kairos/src/client/terrain.ts` — malhas chunked sem costura + água contínua nos rios/costa + shader PBR/TSL por altitude/declive/rio + `heightMap` `Float32` `DataTexture` (`makeTerrainChunks`).
- `packages/kairos/src/net/*` — Co-op LAN & Online determinístico (`host`, `client` com `ping`/`pong` RTT, `lan`, `do` Cloudflare Durable Objects Hibernation + `lobby` transporte-agnóstico sobre `world.save()`/`world.restore()`, 0 bytes de `three`/`pixi.js`).
- `packages/kairos/src/cli/*` — CLI nativo sem Chrome sobre Dawn (`dev`, `build`, `inspect`, `preview`, `shot`, `doctor`, `bench` com `_dedupe.ts` e zero Chrome/Playwright).
- `packages/kairos/src/testing/*` — `scenario`, `shuffle`, `invariant`, `bot`, `motion`, `scene`, `scene-2d`.
- `packages/oxlint/src/*` — regras ESTree `kairos/*` + preset compilado (`dist/*.js` + `.d.ts`) escopado via `overrides.files`.

## Invariantes (Nunca Negociáveis)
1. **Determinismo bit-a-bit entre runtimes (`bun` === `node`):** mesma `seed` + mesmos `IntentEnvelope`s (incluindo `value`/`target`) = mesmo `StateHash` sobre todo estado do `World`.
2. **Um só armazém ECS com acesso imposto:** presença por componente (`world.isRegistered`), `query({ all, none })`, campos tipados e `owns`/`reads` validados na montagem (recusa leitor + escritor na mesma fase).
3. **Hot loop 100% puro (`sim/`):** zero `Effect`, `Fiber`, `Promise`, `Math` não-determinístico ou alocação por tick.
4. **Regra do consumidor real:** nada entra na engine sem o jogo chamar no mesmo ciclo; o que ficou sem uso sai.
5. **Simulação desacoplada da tela e do áudio:** `World` nunca conhece DOM, câmera, áudio, `three` ou `pixi.js`; `FxClock` roda separado de `SimClock`, e `makeSoundStage` / `makeCuePresenter` (`EventCueRule`) projetam o `World` puro para vozes vivas ou gravação offline (`kairos shot`) sem sujar o `World`.
6. **Banimento absoluto de Chrome/Playwright/Puppeteer:** 100% dos testes, previews, vídeos `.mp4` (com overlay HUD SVG/PNG e áudio estéreo mixado) e benchmarks rodam em `bun test` + CLI Dawn nativo.

## Plano Ativo
Um único roadmap no repositório: [`docs/COEVOLUTION_ROADMAP.md`](./COEVOLUTION_ROADMAP.md).
