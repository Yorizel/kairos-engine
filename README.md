# Kairos Engine

**Data-oriented, Effect v4-native, agent-first 3D & MMO game engine.**
Built directly on `effect@4.2.1`, SoA ECS, TypeScript 7.1 (`tsrs`), `oxlint`, Three.js WebGPU/TSL (`r188`), and `@alchemy.run/domain` — with zero adapters, zero glue, zero codegen, and strict mechanical gates.

## Core Design

- **100% Native Effect v4.2.1:** direct imports of `effect/*` (`Graph`, `Arbitrary`, `Schema`, `Layer`, `Context.Service`, etc.) — no `adapters/` or wrapper layers.
- **Zero Escape Hatches:** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, zero `as` (not even `as const`), zero `any`, zero `!`, zero mocks.
- **7 Irreducible Simulation Primitives (`@kairos/sim`, pure ES2023):** `World`, `SimClock`, `SpatialFrame`, `TagSystem`, `StatGraph`, `ActionRuntime`, `IntentScheduler`.
- **Genre-Agnostic Core:** zero game-domain vocabulary inside `@kairos/*`.
- **Deterministic by Construction:** pure synchronous SoA hot ticks (0 allocs/tick), `RngStream`, `ScheduleShuffle`, and `Arbitrary.checkEffect`.

## Documentation

- [`AGENTS.md`](./AGENTS.md) — Engineering constitution and strict rules
- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — Package DAG, 7 primitives, boundaries, and lint/arch gates
- [`docs/ROADMAP.md`](./docs/ROADMAP.md) — Piece-by-piece POC plan and milestones M1–M5

## Commands

```sh
bun install          # Bun workspaces (isolated linker + catalog)
bun run check        # tsrs + oxlint (@kairos/oxlint-plugin + import/no-cycle)
bun run test         # Real headless tests (zero mocks)
```

## License

[MIT](./LICENSE) © 2026 Manoel Neto
