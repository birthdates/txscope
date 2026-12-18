# txscope Architecture

`txscope` separates its formal concurrency engine (`src/engine/`) from both its interactive web workbench (`src/App.tsx`, `src/components/`) and its terminal CLI (`src/cli.ts`). The engine has zero runtime dependencies and compiles cleanly for both browser ESM (Vite) and Node.js (`NodeNext`).

## Module Layout

```text
src/
├── engine/
│   ├── types.ts        # Core domain model: schedules, tuple versions, snapshots, locks, DSG edges
│   ├── parser.ts       # .txs DSL parser & formatter with line-numbered error reporting
│   ├── graph.ts        # Adya DSG cycle finder, SSI dangerous structure detector, anomaly classifier
│   ├── simulator.ts    # Step-by-step MVCC + Strict 2PL execution engine
│   ├── scenarios.ts    # 10 real-world concurrency scenarios with invariant evaluators
│   ├── analyzer.ts     # Cross-level compatibility matrix runner
│   └── index.ts        # Public barrel export
├── components/
│   ├── DsgGraph.tsx    # Interactive SVG Dependency Serialization Graph renderer
│   └── MvccChains.tsx  # Live tuple version chain & lock/WFG viewer
├── cli.ts              # Command-line runner (list, run, matrix, check)
├── App.tsx             # Interactive workbench UI
└── styles.css          # Dark-mode design system tokens and layout
```

## Concurrency Control Models

### 1. MVCC Models (`read_uncommitted`, `read_committed`, `snapshot_isolation`, `serializable_ssi`)
Every key maps to an append-only array of `TupleVersion` entries (`xmin`, `xmax`, `committedByXmin`, `abortedByXmin`). Visibility rules vary by isolation level:

- **Read Uncommitted**: observes the newest non-aborted version (exposes `G1a`/`G1b` dirty reads and `G0` dirty writes).
- **Read Committed**: captures a fresh snapshot at each statement, filtering to committed transactions.
- **Snapshot Isolation**: captures a single snapshot at transaction start and enforces **First-Committer-Wins** for concurrent writes to the same key (preventing `P4` Lost Update and `G0` Dirty Write, while still permitting `G2-item` Write Skew and `G2` Phantoms).
- **Serializable (SSI)**: extends Snapshot Isolation with `SIREAD` predicate locks and monitors consecutive `rw`-antidependency edges (`T1 --rw--> T2 --rw--> T3`). Committing a transaction that completes a dangerous structure aborts with `SSI-ABORT` (`SQLSTATE 40001`).

### 2. Lock-Based Models (`repeatable_read_2pl`, `serializable_2pl`)
- Transactions acquire Shared (`S`) locks on reads and Exclusive (`X`) locks on writes, held until commit/abort (Strict 2PL).
- **`serializable_2pl`** additionally acquires predicate/range locks on `PREAD(prefix)` to block phantom `INSERT`s.
- A wait-for graph (WFG) cycle detector aborts the requesting victim transaction upon deadlock and releases its locks.

## Adya DSG Classification

Edges are deduplicated by `(from, to, type, key)` where `type ∈ { wr, ww, rw }`. After execution, elementary directed cycles among committed transactions are classified as:

| Code | Phenomenon | Graph Signature |
| --- | --- | --- |
| `G0` | Dirty Write | Cycle of only `ww` edges |
| `G1a` | Aborted Read | Reader observed uncommitted write from later-aborted tx |
| `G1b` | Intermediate Read | Reader observed uncommitted in-flight version |
| `G1c` | Circular Information Flow | Cycle of `wr` / `ww` edges without `rw` |
| `P4` | Lost Update | 2-tx cycle on a single key involving `rw` + `ww` |
| `G-single` | Read Skew / Non-Repeatable Read | Cycle with `wr` and exactly one `rw` edge |
| `G2-item` | Write Skew | Multi-key `rw` cycle without predicate read |
| `G2` | Phantom / Anti-Dependency Cycle | Cycle involving predicate read anti-dependencies |
