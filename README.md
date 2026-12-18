# txscope

**Interactive database transaction isolation, MVCC version-chain, and Adya dependency serialization graph (DSG) analyzer.**

![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)
![CI](https://img.shields.io/badge/CI-GitHub%20Actions-brightgreen.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6.svg)
![Tests](https://img.shields.io/badge/tests-vitest-6e9f18.svg)

`txscope` lets backend and systems engineers **explore, step through, and formally verify** concurrent database schedules across ANSI SQL isolation levels, Snapshot Isolation, Serializable Snapshot Isolation (SSI), and Strict 2PL — both in an **interactive web workbench** and a **CLI tool**.

![txscope interactive workbench preview](./assets/txscope-preview.svg)

---

## Why txscope?

Concurrency bugs rarely show up in single-threaded unit tests. Understanding *why* PostgreSQL's `REPEATABLE READ` (Snapshot Isolation) prevents Lost Updates yet allows **Write Skew (`G2-item`)**, or *why* `SERIALIZABLE` (SSI) occasionally aborts a serializable schedule with `SQLSTATE 40001`, requires seeing the actual version chains and dependency edges side by side.

`txscope` provides:
- **6 Formal Isolation Engines** — `Read Uncommitted`, `Read Committed`, `Repeatable Read (2PL)`, `Snapshot Isolation`, `Serializable (SSI)`, and `Serializable (Strict 2PL)`
- **Adya DSG Builder & Cycle Detector** — live `wr`, `ww`, and `rw` dependency edges with automated classification of `G0`, `G1a`, `G1b`, `G1c`, `P4`, `G-single`, `G2-item`, and `G2`
- **Live MVCC Tuple Version Chains** — inspect `xmin`, `xmax`, commit/abort visibility, `SIREAD` / `S` / `X` locks, and wait-for graphs at every step
- **10 Built-in Real-World Scenarios** — including *On-Call Doctor Write Skew*, *Dual-Account Overdraft*, *Lost Inventory Update*, *Bank Transfer Read Skew*, *Phantom Room Booking*, *Strict 2PL Deadlock*, and *SSI Conservative False Positive*
- **Custom `.txs` Schedule DSL** — write and share concurrent schedules in plain text, edit them live in the browser, or verify them in CI with the CLI

---

## Terminal Preview

```text
$ txscope matrix on-call-write-skew

On-Call Doctor Write Skew — Isolation Compatibility Matrix

  Level                        Outcome       Findings
  ────────────────────────────────────────────────────────────────────────
  Read Uncommitted             ANOMALY      G2-item · INVARIANT VIOLATED
  Read Committed               ANOMALY      G2-item · INVARIANT VIOLATED
  Repeatable Read (2PL)        DEADLOCK     DEADLOCK
  Snapshot Isolation           ANOMALY      G2-item · INVARIANT VIOLATED
  Serializable (SSI)           ABORT (SSI)  SSI-ABORT
  Serializable (Strict 2PL)    DEADLOCK     DEADLOCK

  Minimum safe level: Serializable (SSI)
```

```text
$ txscope matrix ssi-false-positive-chain

SSI Dangerous Structure (False Positive) — Isolation Compatibility Matrix

  Level                        Outcome       Findings
  ────────────────────────────────────────────────────────────────────────
  Read Uncommitted             CLEAN        Serializable
  Read Committed               CLEAN        Serializable
  Repeatable Read (2PL)        CLEAN        Serializable
  Snapshot Isolation           CLEAN        Serializable
  Serializable (SSI)           ABORT (SSI)  SSI-ABORT
  Serializable (Strict 2PL)    CLEAN        Serializable

  Minimum safe level: Read Uncommitted
```

---

## Quick Start

```bash
# Install dependencies
npm install

# Start the interactive web workbench
npm run dev

# Build both the web app and the CLI
npm run build

# Run the test suite
npm test

# Type-check strictly
npm run typecheck
```

### CLI Usage

```bash
# List all built-in concurrency scenarios
node dist-cli/cli.js list

# Step-by-step trace for a specific isolation level
node dist-cli/cli.js run bank-transfer-read-skew --isolation rc

# Compare all 6 isolation levels side by side
node dist-cli/cli.js matrix lost-inventory-update

# Check a custom .txs schedule file
node dist-cli/cli.js check examples/write-skew.txs
```

---

## Schedule DSL (`.txs`)

```text
NAME Dual-Account Overdraft Skew
INVARIANT checking + savings >= 0
INIT checking=100, savings=100

T1: BEGIN; R(checking); R(savings)
T2: BEGIN; R(checking); R(savings)
T1: W(checking, -100)
T2: W(savings, -100)
T1: COMMIT
T2: COMMIT
```

Supported operations: `BEGIN`, `R(key)`, `W(key, value)`, `PREAD(prefix)`, `INSERT(key, value)`, `COMMIT`, `ABORT`. Multiple operations can be chained on a single line using `;`.

---

## Architecture

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for a deep dive into the MVCC version model, Strict 2PL lock manager, SSI dangerous structure detector, and Adya DSG classification rules.

---

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see the [LICENSE](./LICENSE) file for the full text.
