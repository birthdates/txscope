import type {
  AnomalyReport,
  DangerousStructure,
  DependencyEdge,
  TxStatus,
} from './types.js';

export function makeEdgeKey(from: string, to: string, type: DependencyEdge['type'], key: string): string {
  return `${from}|${type}|${to}|${key}`;
}

export function addEdgeUnique(
  edges: DependencyEdge[],
  edge: Omit<DependencyEdge, 'id'>,
): DependencyEdge | null {
  if (edge.from === edge.to || edge.from === 'T0' || edge.to === 'T0') {
    return null;
  }
  const id = makeEdgeKey(edge.from, edge.to, edge.type, edge.key);
  if (edges.some((e) => e.id === id)) {
    return null;
  }
  const full: DependencyEdge = { id, ...edge };
  edges.push(full);
  return full;
}

/**
 * Find elementary directed cycles in the transaction dependency graph.
 * Cycles are canonicalized by rotating the lexicographically smallest node first.
 */
export function findCycles(edges: DependencyEdge[], nodesFilter?: Set<string>): string[][] {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (nodesFilter && (!nodesFilter.has(e.from) || !nodesFilter.has(e.to))) {
      continue;
    }
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    adj.get(e.from)!.add(e.to);
  }

  const nodes = Array.from(adj.keys()).sort();
  const cycles: string[][] = [];
  const seen = new Set<string>();

  for (const start of nodes) {
    const path: string[] = [start];
    const onPath = new Set<string>([start]);

    const dfs = (curr: string) => {
      const neighbors = adj.get(curr);
      if (!neighbors) return;
      for (const next of neighbors) {
        if (next === start && path.length >= 2) {
          const canonical = canonicalizeCycle(path);
          const key = canonical.join('->');
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(canonical);
          }
        } else if (!onPath.has(next) && next > start && path.length < 8) {
          onPath.add(next);
          path.push(next);
          dfs(next);
          path.pop();
          onPath.delete(next);
        }
      }
    };

    dfs(start);
  }

  return cycles;
}

function canonicalizeCycle(cycle: string[]): string[] {
  if (cycle.length === 0) return cycle;
  let minIdx = 0;
  for (let i = 1; i < cycle.length; i++) {
    if ((cycle[i] ?? '') < (cycle[minIdx] ?? '')) {
      minIdx = i;
    }
  }
  return [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
}

/**
 * Find SSI "dangerous structures": two consecutive rw-antidependency edges
 * T1 --rw--> T2 --rw--> T3 where T2 is the pivot transaction.
 */
export function findDangerousStructures(
  edges: DependencyEdge[],
  cycles: string[][],
): DangerousStructure[] {
  const rwEdges = edges.filter((e) => e.type === 'rw');
  const results: DangerousStructure[] = [];
  const seen = new Set<string>();

  for (const e1 of rwEdges) {
    for (const e2 of rwEdges) {
      if (e1.to === e2.from && e1.from !== e1.to && e2.from !== e2.to) {
        const key = `${e1.from}|${e1.to}|${e2.to}|${e1.key}|${e2.key}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const isCycle = cycles.some(
          (c) => c.includes(e1.from) && c.includes(e1.to) && c.includes(e2.to),
        );

        results.push({
          t1: e1.from,
          pivot: e1.to,
          t3: e2.to,
          edge1: e1,
          edge2: e2,
          isCycle,
        });
      }
    }
  }

  return results;
}

/**
 * Classify Adya phenomena & classic ANSI anomalies from a completed simulation graph.
 */
export function classifyCycleAnomalies(
  edges: DependencyEdge[],
  cycles: string[][],
  txStates: Record<string, TxStatus>,
  hadPredicateRead: boolean,
): AnomalyReport[] {
  const reports: AnomalyReport[] = [];
  const addedCodes = new Set<string>();

  const pushUnique = (report: AnomalyReport) => {
    const key = `${report.code}:${report.transactions.slice().sort().join(',')}`;
    if (addedCodes.has(key)) return;
    addedCodes.add(key);
    reports.push(report);
  };

  for (const cycle of cycles) {
    const cycleSet = new Set(cycle);
    const cycleEdges = edges.filter((e) => cycleSet.has(e.from) && cycleSet.has(e.to));
    const types = new Set(cycleEdges.map((e) => e.type));
    const keys = Array.from(new Set(cycleEdges.map((e) => e.key)));

    const allCommitted = cycle.every((t) => txStates[t] === 'committed');
    if (!allCommitted) continue;

    // G0: cycle consisting exclusively of ww edges (Dirty Write)
    if (types.size === 1 && types.has('ww')) {
      pushUnique({
        code: 'G0',
        title: 'Dirty Write (G0)',
        severity: 'critical',
        transactions: cycle,
        keys,
        explanation: `Transactions ${cycle.join(' and ')} overwrote each other's uncommitted writes on ${keys.join(', ')}, creating a ww-cycle in the DSG.`,
        fix: 'Use at least Read Committed with row-level exclusive locks held until commit/abort.',
      });
      continue;
    }

    // G1c: cycle consisting only of wr and ww edges (Circular Information Flow)
    if (!types.has('rw') && types.has('wr')) {
      pushUnique({
        code: 'G1c',
        title: 'Circular Information Flow (G1c)',
        severity: 'critical',
        transactions: cycle,
        keys,
        explanation: `Transactions ${cycle.join(' → ')} formed a wr/ww cycle on ${keys.join(', ')} where each read or overwrote the other's effects.`,
        fix: 'Upgrade to Read Committed or stronger to ensure transactions only observe committed state.',
      });
      continue;
    }

    // Check for Lost Update (P4): 2-tx cycle on the same single key with rw + ww (or rw + rw on same key)
    if (cycle.length === 2 && keys.length === 1 && types.has('rw') && (types.has('ww') || cycleEdges.length >= 2)) {
      const rwCount = cycleEdges.filter((e) => e.type === 'rw').length;
      if (rwCount >= 2 || types.has('ww')) {
        pushUnique({
          code: 'P4',
          title: 'Lost Update (P4)',
          severity: 'critical',
          transactions: cycle,
          keys,
          explanation: `Both ${cycle[0]} and ${cycle[1]} read the same initial version of "${keys[0]}" and wrote back a new value, causing one update to silently overwrite the other.`,
          fix: 'Use atomic updates (UPDATE ... SET x = x - 1), SELECT ... FOR UPDATE, or Snapshot Isolation / Serializable.',
        });
        continue;
      }
    }

    // G-single: Read Skew / Non-Repeatable Read (cycle with exactly ONE rw edge and at least one wr edge)
    const rwEdgesInCycle = cycleEdges.filter((e) => e.type === 'rw');
    if (rwEdgesInCycle.length === 1 && types.has('wr')) {
      pushUnique({
        code: 'G-single',
        title: 'Read Skew / Non-Repeatable Read (G-single)',
        severity: 'warning',
        transactions: cycle,
        keys,
        explanation: `A transaction observed a partial state across ${keys.join(', ')} because it saw one commit's effects via wr while missing another via a single rw anti-dependency.`,
        fix: 'Upgrade to Snapshot Isolation (PostgreSQL REPEATABLE READ) or Repeatable Read (2PL).',
      });
      continue;
    }

    // G2-item: Write Skew (cycle of rw edges across multiple distinct items)
    if (rwEdgesInCycle.length >= 2 && keys.length >= 2 && !hadPredicateRead) {
      pushUnique({
        code: 'G2-item',
        title: 'Write Skew (G2-item)',
        severity: 'critical',
        transactions: cycle,
        keys,
        explanation: `Transactions ${cycle.join(' and ')} read overlapping items (${keys.join(', ')}) from the same snapshot and wrote to disjoint keys, violating a cross-row invariant.`,
        fix: 'Use Serializable isolation (SSI or Strict 2PL), or lock the read set explicitly with SELECT ... FOR UPDATE.',
      });
      continue;
    }

    // G2: General anti-dependency cycle (including Phantoms)
    pushUnique({
      code: 'G2',
      title: hadPredicateRead ? 'Phantom / Anti-Dependency Cycle (G2)' : 'Anti-Dependency Cycle (G2)',
      severity: 'critical',
      transactions: cycle,
      keys,
      explanation: `Transactions ${cycle.join(' → ')} formed a serialization cycle involving predicate or anti-dependencies on ${keys.join(', ')}.`,
      fix: 'Use Serializable isolation (SSI or Strict 2PL with predicate/range locks).',
    });
  }

  return reports;
}
