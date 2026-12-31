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
- [`skills/kairos-look/SKILL.md`](./skills/kairos-look/SKILL.md) — iluminação (`makeLightRig`), materiais/bloom, hit-feel, animação, receitas de Sound Design em camadas e portão `inspect → auditScene → shot`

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
