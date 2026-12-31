# Kairos Engine — Engineering Constitution

Regras invioláveis de `Yorizel/kairos-engine` (complementa `/home/yorizel/AGENTS.md`).

## Host & Ferramentas
- Siga `/home/yorizel/AGENTS.md`: rode `ci advise` e passe comandos pesados (`bun install`, `tsrs`, `oxlint`, `bun test`) por `/home/yorizel/.local/bin/resource-run`.
- Nunca grave bulk em `/tmp`; use `$TMPDIR` ou `~/.cache/ci-tmp/kairos-engine/`.
- **Type-checker:** sempre **`tsrs`** (TS 7.1). **NUNCA** `tsc`.
- **Workspaces:** `bun` com `linker = "isolated"` (`bunfig.toml`) e `catalog` no `package.json` raiz.
- **Hardware local:** GPU **AMD** (nunca assuma NVIDIA/CUDA).
- **Isolamento:** nunca toque arquivos fora de `/home/yorizel/Documents/kairos-engine`.

## Checklist-Guilhotina (Aplicar em Todo Código e Toda Revisão Adversarial Neon ↔ Claude Opus 5.6)
- **Swarm padrão obrigatório:** Implementação com **Gemini 4 Neon** (`opencode` / `google-vertex/gemini-4-neon`, `variant: "high"`) ↔ Revisão Adversarial e Auditoria Zero-Base **sempre** com **Claude Opus 5.6** (`claudeAgent` / `claude-opus-5-6`, `effort: "high"`).
1. **Imports diretos:** importa `effect/*`, `three/webgpu` e `@alchemy.run/domain` diretamente — **ZERO `adapters/`**, fachadas, wrappers ou `createX` redundante.
2. **Estilo declarativo puro, zero indireção & zero retrocompatibilidade:** prefira dados/specs declarativos a funções helper que só adicionam indireção; nenhuma função que só embrulha `Effect.gen` de 1 linha, passthrough de 1 linha ou `Effect.fn` em volta de `sync`. Ao melhorar uma API, **apague a forma antiga na hora** — zero alias, zero shim, zero `@deprecated`.
3. **Sem guards manuais:** zero `isRecord`/`isString` escritos na mão — use `Schema` na borda e `Predicate.*` do `effect/Predicate` no resto.
4. **Zero DTO + mapper redundante** entre dois tipos com o mesmo shape.
5. **Zero barrel `index.ts`**, zero arquivo de ~15 linhas só re-exportando, zero pacote/pasta vazia "para depois" — use subpaths explícitos em `package.json` `exports` e importe direto do arquivo.
6. **Hot loop 20–60 Hz 100% puro:** zero `Effect`, `Fiber`, `Schema.decode`, `new`, `[]`, `.map` ou alocação por tick dentro de `tick`/`step`/`onFrame`.
7. **1 único `World` síncrono (NÃO 7 `Context.Service`/Layers):** as 7 primitivas vivem num único `World` síncrono (`makeWorld` + `world.step()`); na casca Effect existe apenas `Room` (`Context.Service` com `Layer.sync(...)`) chamando `Effect.sync(() => world.step())`.
8. **Zero reimplementação:** não reimplemente grafo, cache, fila, worker, MCP, CLI, event store ou 2PC que `effect@4.2.1` ou `@alchemy.run/domain` já entregam prontos.
9. **Durabilidade só em fatos raros:** via `Domain.Command` + 1 `Layer` de host do Alchemy (`Domain.InMemory | DomainCloudflare.layerDurableObjects() | DomainRivet.layerDurableObjects() | DomainCluster.layerEntities()`) — nunca no tick 60 Hz e sem `HostLayer`/`DurableBridge` custom.
10. **Higiene absoluta:** zero mock (`vi.mock`/`spyOn`), zero `fast-check`, zero `tsc` (só `tsrs`), zero `as` (nem `as const` — use `lit(...)` / `<const T>`), zero `any`, zero `!`, Z3 (`Prove`) só em Node (nunca Bun).

## Fronteiras & Gates
- **Zero vocabulário de gênero no núcleo:** proibido `skill`, `boss`, `hp`, `mana`, `qi`, `raid`, `hitstop`, `limb`, `sect`, `morale`, `crater`, `on_hit`, `on_cast` em `protocol/` e `sim/`.
- **Effect v4.2.1 idiomático na casca:** `Context.Service`, `Layer.effect`, `Effect.fn` / `Effect.fnUntraced`, `Schema.TaggedError`, `Schema.Literals([...])`, `Predicate.*`, `Effect.acquireRelease` + `Scope`, `Random.withSeed`, `TestClock.layer()`, `Arbitrary.checkEffect`.
- **Gates & Lint Máximo (nos DOIS repos — `kairos-engine` e `pathless-heaven` — TODAS as regras = `"error"`, zero warning):**
  - **`@effect/tsgo`** no máximo: `effect-tsgo tsrs --noEmit` + `effect-tsgo oxlint --type-aware`, todas as regras ativas em severidade **`"error"`** (`ignoreEffectWarningsInTscExitCode: false`, `ignoreEffectErrorsInTscExitCode: false`).
  - **Oxlint rigoroso + legibilidade mecanizada (tudo `"error"`):** `typeAware: true`, categorias `correctness`/`suspicious`/`perf`/`pedantic`, plugins `eslint`/`typescript`/`unicorn`/`oxc`/`import`/`promise`, `switch-exhaustiveness-check`, `consistent-type-imports`, `max-lines` (≤400), `max-lines-per-function` (≤100), `max-depth` (≤3), `complexity` (≤15) para manter todo arquivo curto, simples de ler e entender, e **`@kairos/oxlint`** ativo em ambos os repos (com `no-domain-jargon` restrito ao núcleo `kairos`).
  - **Loop Bug → Regra de Lint:** todo bug estrutural ou anti-padrão pego em revisão vira regra `"error"` em `.oxlintrc.json` ou `@kairos/oxlint` para que o erro nunca mais volte.
- **Auditoria Zero-Base a cada 5 iterações (`I05`, `I10`, `I15`, `I20`, `I25`):** revisar **toda** a `kairos-engine` do zero para garantir que ela contém **apenas primitivas puras e 100% agnósticas**; qualquer lógica específica de jogo/gênero que tiver vazado para o núcleo é expulsa imediatamente para plugin do jogo.
