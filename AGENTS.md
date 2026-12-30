# Kairos Engine — Engineering Constitution

Regras invioláveis do repositório `Yorizel/kairos-engine` (complementa `/home/yorizel/AGENTS.md`).

## 1. Host & Ferramentas
- Siga `/home/yorizel/AGENTS.md`: rode `ci advise` e passe comandos pesados (`bun install`, `tsrs`, `oxlint`, `bun test`) por `/home/yorizel/.local/bin/resource-run`.
- Nunca grave bulk em `/tmp`; use `$TMPDIR` ou `~/.cache/ci-tmp/kairos-engine/`.
- **Type-checker:** sempre **`tsrs`** (TS 7.1). **NUNCA** `tsc`.
- **Workspaces:** `bun` com `linker = "isolated"` (`bunfig.toml`) e `catalog` no `package.json` raiz.
- **Hardware local:** GPU **AMD** (nunca assuma NVIDIA/CUDA).
- **Isolamento:** nunca toque arquivos fora de `/home/yorizel/Documents/kairos-engine`.

## 2. Princípios Invioláveis
- **100% Effect v4.2.1 Nativo — ZERO `adapters/` / `effect-adapters/`:** importe `effect/*` (`effect/Graph`, `effect/Arbitrary`, `effect/encoding/SchemaBinary`, `effect/workers/*`, `effect/ai/McpServer`, `effect/ui`) e `three/webgpu` **diretamente**. Proibido criar pastas `adapters/`, `effect-adapters/`, fachadas ou wrappers de conveniência.
- **Soberania Tecnológica:** apenas `effect@4.2.1`, `three@0.188.0` (`three/webgpu` + `three/tsl`) e `@alchemy.run/domain@2.0.0-beta.88` no runtime. Proibido `three.quarks`, `three-plume`, `three-vat`, `rapier`, `fast-check`, React/Vue/Svelte no núcleo.
- **Agnóstica nos 4 Eixos:**
  - **Gênero:** ZERO vocabulário de jogo em `@kairos/*` (proibido `skill`, `boss`, `hp`, `mana`, `qi`, `raid`, `hitstop`, `limb`, `sect`, `morale`, `crater`, `on_hit`, `on_cast`).
  - **Host/Cloud:** execução via `Layer` plugável.
  - **Hardware:** AMD / NVIDIA / Apple; Web / Steam / Mobile.
  - **Arte/IA:** engine lê apenas glTF/GLB + Meshopt + KTX2 + Audio + JSON/TS; receitas de IA vivem em Skills.
- **Zero Glue / Zero Codegen / Zero Escape Hatches:**
  - Sem `*.gen.ts` e sem codegen.
  - `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
  - **ZERO `as`** (nem `as const` — use `lit(...)` / `<const T>`), **ZERO `any`**, **ZERO `!`** (`no-non-null-assertion`).
  - **Hot loop 20–60 Hz puro:** zero `Effect.gen`, zero `Fiber`, zero `Schema.decode` e zero alocações por tick dentro de `tick`/`step`/`onFrame`.
  - **Effect v4.2.1 idiomático** na casca: `Context.Service`, `Layer.effect`, `Effect.fn` / `Effect.fnUntraced`, `Schema.TaggedError`, `Schema.Literals([...])`, `Predicate.*`, `Effect.acquireRelease` + `Scope`, `Random.withSeed`, `TestClock.layer()`, `Arbitrary.checkEffect`.
- **Zero Bloat & Nomes Limpos:** nunca crie pastas/pacotes vazios ou especulativos. Nomes curtos e óbvios (`world.ts`, `clock.ts`, `spatial.ts`, `tags.ts`, `stats.ts`, `actions.ts`, `intents.ts`, `columns.ts`, `component.ts`, `system.ts`, `plugin.ts`).

## 3. Fronteiras & Verificação
- `@kairos/protocol`: 0 dependências runtime.
- `@kairos/sim`: `lib: ["ES2023"], types: []` (sem DOM/Node/Bun); exatamente 7 primitivas irredutíveis.
- **Testes reais, zero mocks:** proibido `vi.mock`, `jest.mock`, `mock.module`, `spyOn`. Sem Chromium em testes unitários.
- **Gates obrigatórios:** `bun run check` (`tsrs` + `oxlint` com `@kairos/oxlint-plugin` e `import/no-cycle`) e `bun run test` devem passar 100% verdes. Fronteiras de pacote são garantidas pelo Bun Isolated Linker + `package.json` `exports`.
