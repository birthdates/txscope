import type { Operation, ScalarValue, Schedule } from './types.js';

function ops(list: Array<Omit<Operation, 'id' | 'index'>>): Operation[] {
  return list.map((o, idx) => ({ ...o, id: `op-${idx}`, index: idx }));
}

export const SCENARIOS: readonly Schedule[] = [
  {
    id: 'on-call-write-skew',
    name: 'On-Call Doctor Write Skew',
    category: 'write-skew',
    description:
      'Classic PostgreSQL Snapshot Isolation anomaly: Alice and Bob are both on call. Each checks that at least 2 doctors are on call, then concurrently takes themselves off call — leaving zero doctors covering the ER.',
    invariantText: 'At least one doctor must remain on call (alice_on_call || bob_on_call).',
    invariantCheck: (state) => {
      const ok = Boolean(state['alice_on_call']) || Boolean(state['bob_on_call']);
      return {
        ok,
        detail: ok
          ? `Safe: alice=${String(state['alice_on_call'])}, bob=${String(state['bob_on_call'])}.`
          : 'VIOLATED: Zero doctors remain on call!',
      };
    },
    initialState: {
      alice_on_call: true,
      bob_on_call: true,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin', note: 'Alice starts request to go off call' },
      { txId: 'T2', kind: 'begin', note: 'Bob starts request to go off call' },
      { txId: 'T1', kind: 'read', key: 'alice_on_call' },
      { txId: 'T1', kind: 'read', key: 'bob_on_call' },
      { txId: 'T2', kind: 'read', key: 'alice_on_call' },
      { txId: 'T2', kind: 'read', key: 'bob_on_call' },
      { txId: 'T1', kind: 'write', key: 'alice_on_call', value: false, note: 'Both seem on call -> go off' },
      { txId: 'T2', kind: 'write', key: 'bob_on_call', value: false, note: 'Both seem on call -> go off' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Upgrade to SERIALIZABLE (SSI or Strict 2PL), or materialize a conflict with SELECT ... FOR UPDATE on both doctors.',
      sqlExample: `BEGIN ISOLATION LEVEL SERIALIZABLE;
SELECT count(*) FROM doctors WHERE on_call = true;
-- Application checks count >= 2
UPDATE doctors SET on_call = false WHERE name = 'Alice';
COMMIT;`,
    },
    tags: ['G2-item', 'write-skew', 'postgres-si'],
  },
  {
    id: 'dual-account-overdraft',
    name: 'Dual-Account Overdraft Skew',
    category: 'write-skew',
    description:
      'A bank allows overdrafting either checking or savings as long as the combined balance stays >= $0. Two concurrent $200 withdrawals pass the check from the same snapshot and drain the combined balance to -$200.',
    invariantText: 'checking + savings >= 0.',
    invariantCheck: (state) => {
      const total = Number(state['checking'] ?? 0) + Number(state['savings'] ?? 0);
      return {
        ok: total >= 0,
        detail: total >= 0 ? `Combined balance $${total} >= $0.` : `VIOLATED: Combined balance is -$${Math.abs(total)}!`,
      };
    },
    initialState: {
      checking: 100,
      savings: 100,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T1', kind: 'read', key: 'checking' },
      { txId: 'T1', kind: 'read', key: 'savings' },
      { txId: 'T2', kind: 'read', key: 'checking' },
      { txId: 'T2', kind: 'read', key: 'savings' },
      { txId: 'T1', kind: 'write', key: 'checking', value: -100, note: 'Withdraw $200 from checking' },
      { txId: 'T2', kind: 'write', key: 'savings', value: -100, note: 'Withdraw $200 from savings' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Lock the parent customer row or use SERIALIZABLE isolation to serialize overlapping balance checks.',
      sqlExample: `BEGIN;
SELECT id FROM accounts WHERE owner_id = 42 FOR UPDATE;
-- Re-read balances after acquiring row locks
UPDATE accounts SET balance = balance - 200 WHERE id = 'checking';
COMMIT;`,
    },
    tags: ['G2-item', 'banking', 'write-skew'],
  },
  {
    id: 'lost-inventory-update',
    name: 'Lost Inventory Counter Update',
    category: 'write-anomaly',
    description:
      'Two checkout workers read stock=10 and each decrements it locally to 9, writing back 9. One sale silently disappears because both overwrote the same initial version.',
    invariantText: 'Two successful decrements from 10 must yield stock = 8.',
    invariantCheck: (state) => {
      const stock = Number(state['stock'] ?? 0);
      return {
        ok: stock !== 9,
        detail: stock === 9 ? 'VIOLATED: stock=9 (one decrement was silently lost!).' : `Consistent stock=${stock}.`,
      };
    },
    initialState: {
      stock: 10,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T1', kind: 'read', key: 'stock' },
      { txId: 'T2', kind: 'read', key: 'stock' },
      { txId: 'T1', kind: 'write', key: 'stock', value: 9, note: 'Worker 1 writes 10 - 1' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'write', key: 'stock', value: 9, note: 'Worker 2 overwrites with 10 - 1' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Use atomic SQL increments/decrements or Snapshot Isolation (First-Committer-Wins) with retry.',
      sqlExample: `UPDATE inventory
SET stock = stock - 1
WHERE sku = 'WIDGET-9' AND stock > 0;`,
    },
    tags: ['P4', 'lost-update', 'ecommerce'],
  },
  {
    id: 'bank-transfer-read-skew',
    name: 'Bank Transfer Read Skew',
    category: 'read-anomaly',
    description:
      'An auditor reads account A ($500). Meanwhile, a transfer moves $100 from A to B and commits. The auditor then reads account B ($600) and computes a phantom total of $1,100 instead of $1,000.',
    invariantText: 'Auditor must observe a consistent sum A + B = 1000.',
    initialState: {
      acct_a: 500,
      acct_b: 500,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin', note: 'Auditor starts balance report' },
      { txId: 'T1', kind: 'read', key: 'acct_a' },
      { txId: 'T2', kind: 'begin', note: 'Transfer $100 A -> B' },
      { txId: 'T2', kind: 'read', key: 'acct_a' },
      { txId: 'T2', kind: 'write', key: 'acct_a', value: 400 },
      { txId: 'T2', kind: 'read', key: 'acct_b' },
      { txId: 'T2', kind: 'write', key: 'acct_b', value: 600 },
      { txId: 'T2', kind: 'commit' },
      { txId: 'T1', kind: 'read', key: 'acct_b', note: 'Sees post-transfer B under RC!' },
      { txId: 'T1', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Use Snapshot Isolation (PostgreSQL REPEATABLE READ) so the auditor reads all accounts from a single point-in-time snapshot.',
      sqlExample: `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT sum(balance) FROM accounts WHERE id IN ('A', 'B');
COMMIT;`,
    },
    tags: ['G-single', 'read-skew', 'mvcc'],
  },
  {
    id: 'dirty-read-aborted-refund',
    name: 'Dirty Read of Aborted Refund',
    category: 'read-anomaly',
    description:
      'T1 tentatively credits a $500 refund to a balance, T2 reads that uncommitted value and approves a payout, and then T1 rolls back due to fraud detection.',
    invariantText: 'Committed transactions must never read uncommitted writes from aborted transactions.',
    initialState: {
      wallet: 100,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T1', kind: 'write', key: 'wallet', value: 600, note: 'Tentative refund +$500' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T2', kind: 'read', key: 'wallet', note: 'Reads dirty $600 under RU!' },
      { txId: 'T1', kind: 'abort', note: 'Fraud check failed — rollback' },
      { txId: 'T2', kind: 'commit', note: 'T2 already acted on ghost money' },
    ]),
    remediation: {
      summary: 'Never run financial workloads at READ UNCOMMITTED. Read Committed is the minimum safe floor.',
      sqlExample: `SET TRANSACTION ISOLATION LEVEL READ COMMITTED;`,
    },
    tags: ['G1a', 'dirty-read', 'payments'],
  },
  {
    id: 'dirty-write-interleaving',
    name: 'Dirty Write Interleaving (G0)',
    category: 'write-anomaly',
    description:
      'Two transactions update both row X and row Y in opposite orders without write locks: T1 writes X, T2 overwrites X and writes Y, then T1 overwrites Y — leaving a mixed state (X=T2, Y=T1).',
    invariantText: 'Either both X and Y reflect T1, or both reflect T2.',
    invariantCheck: (state) => {
      const same = state['x'] === state['y'];
      return {
        ok: same,
        detail: same
          ? `Consistent: x=${String(state['x'])}, y=${String(state['y'])}.`
          : `VIOLATED: Split write x=${String(state['x'])}, y=${String(state['y'])}!`,
      };
    },
    initialState: {
      x: 'init',
      y: 'init',
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T1', kind: 'write', key: 'x', value: 'T1' },
      { txId: 'T2', kind: 'write', key: 'x', value: 'T2' },
      { txId: 'T2', kind: 'write', key: 'y', value: 'T2' },
      { txId: 'T1', kind: 'write', key: 'y', value: 'T1' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'All production databases enforce exclusive row locks on writes to prevent G0 Dirty Writes.',
      sqlExample: `BEGIN ISOLATION LEVEL READ COMMITTED;
UPDATE items SET val = 'T1' WHERE id IN ('x', 'y');
COMMIT;`,
    },
    tags: ['G0', 'dirty-write'],
  },
  {
    id: 'phantom-room-booking',
    name: 'Meeting Room Double-Booking (Phantom)',
    category: 'phantom',
    description:
      'Two teams scan existing bookings for room_A prefix, see none, and each inserts a brand-new booking row. Because no existing row collided, row-level locks alone miss the phantom insert.',
    invariantText: 'Only one booking insert should succeed for the conflicting slot.',
    invariantCheck: (state) => {
      const count = Object.keys(state).filter((k) => k.startsWith('roomA_')).length;
      return {
        ok: count <= 1,
        detail: count <= 1 ? `Safe: ${count} booking recorded.` : `VIOLATED: ${count} conflicting bookings inserted!`,
      };
    },
    initialState: {
      roomB_10am: 'ops',
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T1', kind: 'predicate_read', predicate: 'roomA_', note: 'Check if roomA is free' },
      { txId: 'T2', kind: 'predicate_read', predicate: 'roomA_', note: 'Check if roomA is free' },
      { txId: 'T1', kind: 'insert', key: 'roomA_team1', value: 'booked' },
      { txId: 'T2', kind: 'insert', key: 'roomA_team2', value: 'booked' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Use SERIALIZABLE isolation (predicate locks / SSI), or enforce a PostgreSQL EXCLUDE USING gist constraint on the time range.',
      sqlExample: `ALTER TABLE bookings ADD CONSTRAINT no_overlap
  EXCLUDE USING gist (room_id WITH =, time_range WITH &&);`,
    },
    tags: ['G2', 'phantom', 'scheduling'],
  },
  {
    id: 'strict-2pl-deadlock',
    name: 'Mutual Deadlock in Strict 2PL',
    category: 'deadlock',
    description:
      'T1 locks account A then requests B, while T2 locks B then requests A. Under lock-based isolation (RR-2PL / S-2PL), a wait-for graph cycle forms immediately and one transaction must be aborted.',
    invariantText: 'Classic lock-order inversion demonstrating WFG deadlock detection.',
    initialState: {
      acct_a: 1000,
      acct_b: 1000,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T1', kind: 'write', key: 'acct_a', value: 900 },
      { txId: 'T2', kind: 'write', key: 'acct_b', value: 950 },
      { txId: 'T1', kind: 'write', key: 'acct_b', value: 1050, note: 'Waits for T2 lock on acct_b' },
      { txId: 'T2', kind: 'write', key: 'acct_a', value: 950, note: 'Cycle! Waits for T1 lock on acct_a' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T2', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Always acquire locks in a deterministic canonical order (e.g., sort account IDs lexicographically before updating).',
      sqlExample: `-- Always lock lower ID first
SELECT * FROM accounts WHERE id IN (101, 204) ORDER BY id FOR UPDATE;`,
    },
    tags: ['deadlock', '2pl', 'wfg'],
  },
  {
    id: 'non-repeatable-price-read',
    name: 'Non-Repeatable Price Read',
    category: 'read-anomaly',
    description:
      'An order service reads SKU price ($50) to display at checkout, an admin updates the price to $75 and commits, and the same checkout transaction reads the price again for billing — seeing $75.',
    invariantText: 'A transaction reading the same key twice must observe a consistent value.',
    initialState: {
      sku_price: 50,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin', note: 'Checkout session begins' },
      { txId: 'T1', kind: 'read', key: 'sku_price', note: 'Display quote to user' },
      { txId: 'T2', kind: 'begin', note: 'Admin reprices SKU' },
      { txId: 'T2', kind: 'write', key: 'sku_price', value: 75 },
      { txId: 'T2', kind: 'commit' },
      { txId: 'T1', kind: 'read', key: 'sku_price', note: 'Re-read for invoice charge' },
      { txId: 'T1', kind: 'commit' },
    ]),
    remediation: {
      summary: 'Use REPEATABLE READ (Snapshot Isolation or 2PL) when multiple reads inside a transaction must agree.',
      sqlExample: `BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT price FROM skus WHERE id = 'PRO-PLAN';
-- ... validate & charge same quoted price ...
COMMIT;`,
    },
    tags: ['G-single', 'non-repeatable-read'],
  },
  {
    id: 'ssi-false-positive-chain',
    name: 'SSI Dangerous Structure (False Positive)',
    category: 'ssi-internals',
    description:
      'A 3-transaction chain T1 --rw--> T2 --rw--> T3 with NO cycle. Snapshot Isolation allows it cleanly (it is actually serializable as T1 → T2 → T3), yet SSI conservatively aborts because it detects two adjacent rw-antidependency edges.',
    invariantText: 'No cycle exists — demonstrates SSI precision trade-off (PostgreSQL 40001).',
    initialState: {
      a: 1,
      b: 1,
    },
    operations: ops([
      { txId: 'T1', kind: 'begin' },
      { txId: 'T2', kind: 'begin' },
      { txId: 'T3', kind: 'begin' },
      { txId: 'T1', kind: 'read', key: 'a', note: 'T1 reads old a=1' },
      { txId: 'T2', kind: 'read', key: 'b', note: 'T2 reads old b=1' },
      { txId: 'T2', kind: 'write', key: 'a', value: 2, note: 'Creates T1 --rw(a)--> T2' },
      { txId: 'T3', kind: 'write', key: 'b', value: 2, note: 'Creates T2 --rw(b)--> T3' },
      { txId: 'T2', kind: 'commit' },
      { txId: 'T1', kind: 'commit' },
      { txId: 'T3', kind: 'commit', note: 'SSI flags pivot T2 and aborts T3!' },
    ]),
    remediation: {
      summary: 'False-positive aborts are expected under SSI. Always wrap SERIALIZABLE transactions in an idempotent retry loop for SQLSTATE 40001.',
      sqlExample: `while (attempts < 3) {
  try {
    await runInSerializableTx();
    break;
  } catch (err) {
    if (err.code !== '40001') throw err;
  }
}`,
    },
    tags: ['ssi', 'false-positive', '40001'],
  },
];

export function getScenarioById(id: string): Schedule | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

export function getInitialStateSummary(state: Record<string, ScalarValue>): string {
  return Object.entries(state)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ');
}
