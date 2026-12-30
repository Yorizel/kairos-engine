# Kairos Engine

**Data-oriented, Effect v4-native, agent-first 3D & MMO game engine.**
Built directly on `effect@4.2.1`, SoA ECS, TypeScript 7.1 (`tsrs`), and `oxlint` — zero adapters, zero barrel `index.ts`, zero codegen, zero escape hatches.

## Packages (POC v0.1)

- `packages/kairos` (`kairos`) — single consolidated package with explicit file subpaths in `package.json` `exports` (zero barrel files):
  - `kairos/protocol/*` — 0 runtime deps (`lit`, `ids`, `phase`, `volume`, `intent`, `cue`, `snapshot`).
  - `kairos/sim/*` — 1 synchronous `World` holding the 7 irreducible SoA primitives (`columns`, `world`, `clock`, `spatial`, `tags`, `stats`, `actions`, `intents`, `plugin`) + `Room` Effect v4 `Context.Service`.
  - `kairos/testing/*` — `scenario`, `shuffle`, `invariant` (`TestClock`, `Random`, `Arbitrary`).
- `packages/oxlint` (`@kairos/oxlint`) — 5 lean ESTree rules (`kairos/*`) on top of `oxlint`'s Rust built-ins (zero `as`, zero `!`, zero `any`, `import/no-cycle`).

## Docs

- [`AGENTS.md`](./AGENTS.md) — Engineering constitution & 10-point anti-bloat checklist
- [`docs/DESIGN.md`](./docs/DESIGN.md) — Consolidated design, 7 primitives, and roadmap

## Commands

```sh
bun install          # Bun workspaces (isolated linker + catalog)
bun run check        # tsrs + oxlint (@kairos/oxlint + import/no-cycle)
bun run test         # Real headless tests (zero mocks)
```

## License

[MIT](./LICENSE) © 2026 Manoel Neto
