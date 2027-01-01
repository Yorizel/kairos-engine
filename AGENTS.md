# Kairos Engine — Engineering Constitution

Regras invioláveis de `Yorizel/kairos-engine` (complementa `/home/yorizel/AGENTS.md`).

## Host & Ferramentas
- Siga `/home/yorizel/AGENTS.md`: rode `ci advise` e passe comandos pesados (`bun install`, `bun run check`, `bun run test`) por `/home/yorizel/.local/bin/ci run`.
- Nunca grave bulk em `/tmp`; use `$TMPDIR` ou `~/.cache/ci-tmp/kairos-engine/`.
- **Type-checker:** sempre **`effect-tsgo tsrs --noEmit`**. **NUNCA** `tsc`.
- **Workspaces:** `bun` com `linker = "isolated"` (`bunfig.toml`) e `catalog` no `package.json` raiz.
- **Hardware local:** GPU **AMD** (nunca assuma NVIDIA/CUDA).
- **🚫 BANIMENTO ABSOLUTO DE CHROME/PLAYWRIGHT/PUPPETEER:** é **PROIBIDO** abrir Chrome, Chromium, Playwright, Puppeteer ou qualquer navegador headless para testes, playtests, Hill-Climb, screenshots, vídeos `.mp4` ou benchmarks! Agentes validam lógica com `bun test` + `kairos/testing` + `effect@4.2.1` (ZERO mocks) e 100% do ciclo visual/GPU (3D e 2D) via CLI nativo Dawn sem Chrome: **`kairos preview`**, **`kairos shot` (PNG / `.mp4` + overlay SVG/PNG)**, **`kairos doctor`** e **`kairos bench`**. Só o dono abre o navegador (`kairos dev`) para jogar.
- **Isolamento:** esta repo mexe apenas em `/home/yorizel/Documents/kairos-engine`.
- **Geração de imagens (`nano-banana`):** siga a seção `Images` em `/home/yorizel/AGENTS.md` (`nano-banana -o out.png "prompt"`, drafts com `-m gemini-3.1-flash-image`, brutos em `~/.cache/ci-tmp/kairos-engine/`).

## Regras Anti-Bloat
1. **Regra do consumidor real:** nada entra na engine sem o jogo chamar no mesmo ciclo; o que ficou sem uso sai.
2. **Imports diretos:** importa `effect/*` e `three/webgpu` / `pixi.js` (`peerDependencies`) diretamente — **ZERO `adapters/`**, wrappers de 1 linha ou helpers que só adicionam indireção.
3. **Estilo declarativo & zero retrocompatibilidade:** prefira dados/specs declarativos; ao melhorar uma API, **apague a forma antiga na hora** (zero alias, zero shim, zero `@deprecated`).
4. **Sem guards manuais:** use `Schema` na borda e `Predicate.*` do `effect/Predicate` no resto.
5. **Só os 10 arquivos de entrada reexportam (`packages/kairos/src/entries/*.ts`):** exports nomeados explícitos (nunca `export *`), `"sideEffects": false`, zero barrel `index.ts` nos diretórios internos.
6. **Hot loop 100% puro em `sim/`:** zero `Effect`, `Fiber`, `Promise`, `Math` não-determinístico ou alocação por tick. Em `client/`, não recriar geometria/material por quadro.
7. **1 único `World` síncrono:** toda simulação roda diretamente sobre `World` síncrono SoA (`world.step()`, `world.stateHash()`, `world.snapshot()`).
8. **Zero reimplementação:** use o que `effect@4.2.1` já entrega (`Graph`, `Schema`, `Arbitrary`, `Random`, `KeyValueStore`, `Predicate`, `effect/cli`, `effect/ui`).
9. **Zero vocabulário de gênero ou fornecedor em `src/`:** toda a `kairos` (`protocol/`, `sim/`, `client/`, `client-2d/`, `net/`, `testing/`, `cli/`) é 100% agnóstica de gênero e fornecedor (zero `Talus`/`ThreeRT`/`Alchemy`/`Blender` em `src/`).

## Gates & Lint (O Lint Manda)
- `bun run check`: `effect-tsgo tsrs --noEmit` + `effect-tsgo oxlint --type-aware --deny-warnings` (**0 erros, 0 warnings**).
- Categorias Oxlint: `correctness`, `suspicious` e `perf` em `"error"`, `strict: true` ligado na própria engine, `complexity <= 15`, `max-depth <= 3`, `max-params <= 5`, `import/no-cycle` (`ignoreTypes: false`), **`prefer-const: "error"`**, **`kairos/no-client-world-write: "error"`**, e `@kairos/oxlint` escopado por `overrides.files`.
- **Arquivo coeso não se divide à força:** use `max-lines: 800` apenas como alarme, sem teto artificial por função.
- **Bug vira teste real** (sem mocks); nova regra de lint só na segunda ocorrência e de preferência nativa.
- Revisão adversarial por fatia + auditoria final com **Claude Opus 5.6**.
