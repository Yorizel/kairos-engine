# Kairos Engine — Design & Invariantes

Engine ECS data-oriented em TypeScript (`tsrs`), `effect@4.2.1` e Three.js WebGPU (`three` como `peerDependency`), 100% agnóstica de gênero. **Dependências:** `effect`, `vite` (CLI), `three` (`peerDependency`). **Zero plugins padrão na engine** — todo domínio de jogo vive em plugins do jogo.

## Estrutura
- `packages/kairos/src/protocol/*` — tipos e matemática determinística (`0` deps runtime).
- `packages/kairos/src/sim/*` — 1 único `World` síncrono SoA (`columns`, `world`, `clock`, `spatial`, `tags`, `stats`, `actions`, `intents`, `events`, `fsm`, `plugin`).
- `packages/kairos/src/client/*` — primitivas WebGPU agnósticas (`renderer`, `camera`, `input`, `scene`, `vfx`, `ui`, `fx-clock`).
- `packages/kairos/src/cli/*` — `kairos dev` e `kairos build --target web` (`kairos.config.ts`).
- `packages/kairos/src/testing/*` — `scenario`, `shuffle`, `invariant`.
- `packages/oxlint/src/*` — regras ESTree `kairos/*` escopadas via `overrides.files`.

## Invariantes (Nunca Negociáveis)
1. **Determinismo bit-a-bit entre runtimes (`bun` === `node`):** mesma `seed` + mesmos `IntentEnvelope`s = mesmo `StateHash` sobre todo estado do `World`.
2. **Um só armazém ECS com acesso imposto:** presença por componente, `query({ all, none })`, campos tipados e `owns`/`reads` validados na montagem (recusa leitor + escritor na mesma fase).
3. **Hot loop 100% puro (`sim/`):** zero `Effect`, `Fiber`, `Promise`, `Math` não-determinístico ou alocação por tick.
4. **Regra do consumidor real:** nada entra na engine sem o jogo chamar no mesmo ciclo; o que ficou sem uso sai.
5. **Simulação desacoplada da tela:** `World` nunca conhece DOM, câmera, áudio ou `three`; `FxClock` roda separado de `SimClock`.

## Plano Ativo
Um único roadmap no repositório: [`docs/COEVOLUTION_ROADMAP.md`](./COEVOLUTION_ROADMAP.md).
