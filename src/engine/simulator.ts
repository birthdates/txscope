import {
  addEdgeUnique,
  classifyCycleAnomalies,
  findCycles,
  findDangerousStructures,
} from './graph.js';
import type {
  AnomalyReport,
  DependencyEdge,
  IsolationLevel,
  LockEntry,
  Operation,
  ScalarValue,
  Schedule,
  Snapshot,
  StepEvent,
  TupleVersion,
  TxStatus,
} from './types.js';

interface SimTxMeta {
  txId: string;
  startOrder: number;
  commitOrder: number | null;
  snapshot: Snapshot | null;
  readKeys: Set<string>;
  readVersions: Map<string, string>; // key -> versionId last read
  readPredicates: Set<string>;
  writtenKeys: Set<string>;
  abortReason?: string;
}

function cloneVersions(
  chains: Record<string, TupleVersion[]>,
): Record<string, TupleVersion[]> {
  const out: Record<string, TupleVersion[]> = {};
  for (const [k, list] of Object.entries(chains)) {
    out[k] = list.map((v) => ({ ...v }));
  }
  return out;
}

function cloneLocks(locks: LockEntry[]): LockEntry[] {
  return locks.map((l) => ({ ...l }));
}

function isLockMode(level: IsolationLevel): boolean {
  return level === 'repeatable_read_2pl' || level === 'serializable_2pl';
}

function txOrder(txMeta: Map<string, SimTxMeta>, txId: string): number {
  return txMeta.get(txId)?.startOrder ?? 0;
}

function buildSnapshot(
  stepIndex: number,
  txStates: Record<string, TxStatus>,
  txMeta: Map<string, SimTxMeta>,
  selfTxId: string,
  commitCounter: number,
): Snapshot {
  const committedTxns: string[] = ['T0'];
  const activeTxns: string[] = [];
  let minActive = commitCounter + 1;

  for (const [txId, st] of Object.entries(txStates)) {
    if (st === 'committed') {
      committedTxns.push(txId);
    } else if ((st === 'active' || st === 'blocked') && txId !== selfTxId) {
      activeTxns.push(txId);
      const ord = txOrder(txMeta, txId);
      if (ord < minActive) minActive = ord;
    }
  }

  return {
    takenAtStep: stepIndex,
    xmin: minActive,
    xmax: commitCounter + 1,
    committedTxns,
    activeTxns,
  };
}

function isVersionVisible(
  version: TupleVersion,
  txId: string,
  level: IsolationLevel,
  snapshot: Snapshot | null,
  txStates: Record<string, TxStatus>,
): boolean {
  // Always see own uncommitted writes
  if (version.xmin === txId) {
    return true;
  }

  // Never see versions created by an aborted transaction
  if (version.abortedByXmin) {
    return false;
  }

  // Read Uncommitted sees any non-aborted latest version
  if (level === 'read_uncommitted') {
    return true;
  }

  // Bootstrap initial state T0 is always visible
  if (version.xmin === 'T0') {
    return true;
  }

  // For RC, SI, SSI: must be committed AND (for SI/SSI) in snapshot
  if (level === 'read_committed') {
    return version.committedByXmin && txStates[version.xmin] === 'committed';
  }

  // Snapshot Isolation / SSI
  if (!snapshot) {
    return version.committedByXmin && txStates[version.xmin] === 'committed';
  }
  return version.committedByXmin && snapshot.committedTxns.includes(version.xmin);
}

function findLatestVisibleVersion(
  chain: TupleVersion[] | undefined,
  txId: string,
  level: IsolationLevel,
  snapshot: Snapshot | null,
  txStates: Record<string, TxStatus>,
): TupleVersion | null {
  if (!chain || chain.length === 0) return null;
  for (let i = chain.length - 1; i >= 0; i--) {
    const v = chain[i];
    if (v && isVersionVisible(v, txId, level, snapshot, txStates)) {
      return v;
    }
  }
  return null;
}

function matchesPredicate(key: string, predicate: string): boolean {
  return key.startsWith(predicate);
}

function findWaitForCycles(
  waitsFor: Array<{ waiter: string; holder: string; key: string }>,
): string[][] {
  const adj = new Map<string, Set<string>>();
  for (const w of waitsFor) {
    if (!adj.has(w.waiter)) adj.set(w.waiter, new Set());
    adj.get(w.waiter)!.add(w.holder);
  }
  const cycles: string[][] = [];
  const seen = new Set<string>();
  for (const start of adj.keys()) {
    const path = [start];
    const dfs = (curr: string) => {
      for (const next of adj.get(curr) ?? []) {
        if (next === start && path.length >= 2) {
          const min = [...path].sort()[0] ?? start;
          const idx = path.indexOf(min);
          const canon = [...path.slice(idx), ...path.slice(0, idx)];
          const key = canon.join('->');
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(canon);
          }
        } else if (!path.includes(next) && path.length < 8) {
          path.push(next);
          dfs(next);
          path.pop();
        }
      }
    };
    dfs(start);
  }
  return cycles;
}

function collectFinalState(chains: Record<string, TupleVersion[]>): Record<string, ScalarValue> {
  const state: Record<string, ScalarValue> = {};
  for (const [key, chain] of Object.entries(chains)) {
    for (let i = chain.length - 1; i >= 0; i--) {
      const v = chain[i];
      if (v && v.committedByXmin && !v.abortedByXmin) {
        state[key] = v.value;
        break;
      }
    }
  }
  return state;
}

export function simulateSchedule(schedule: Schedule, level: IsolationLevel): import('./types.js').SimulationResult {
  const chains: Record<string, TupleVersion[]> = {};
  let versionCounter = 1;
  for (const [key, value] of Object.entries(schedule.initialState)) {
    chains[key] = [
      {
        id: `v${versionCounter++}`,
        key,
        value,
        xmin: 'T0',
        xmax: null,
        committedByXmin: true,
        abortedByXmin: false,
        createdAtStep: -1,
      },
    ];
  }

  const txStates: Record<string, TxStatus> = {};
  const txMeta = new Map<string, SimTxMeta>();
  const locks: LockEntry[] = [];
  let waitsFor: Array<{ waiter: string; holder: string; key: string }> = [];
  const edges: DependencyEdge[] = [];
  const anomalies: AnomalyReport[] = [];
  const steps: StepEvent[] = [];
  const dirtyReaders = new Set<string>();
  const nonRepeatableReadSet = new Map<string, Map<string, string>>(); // txId -> key -> firstVersionId
  let hadPredicateRead = false;
  let commitCounter = 0;
  let startCounter = 0;
  let hadConflictAbort = false;
  let hadSsiAbort = false;
  let hadDeadlock = false;

  // Initialize transaction states
  for (const op of schedule.operations) {
    if (!(op.txId in txStates)) {
      txStates[op.txId] = 'not_started';
    }
  }

  const ensureTxStarted = (txId: string, stepIndex: number): SimTxMeta => {
    let meta = txMeta.get(txId);
    if (!meta) {
      startCounter += 1;
      const snap =
        level === 'snapshot_isolation' || level === 'serializable_ssi'
          ? buildSnapshot(stepIndex, txStates, txMeta, txId, commitCounter)
          : null;
      meta = {
        txId,
        startOrder: startCounter,
        commitOrder: null,
        snapshot: snap,
        readKeys: new Set(),
        readVersions: new Map(),
        readPredicates: new Set(),
        writtenKeys: new Set(),
      };
      txMeta.set(txId, meta);
      txStates[txId] = 'active';
    } else if (txStates[txId] === 'not_started') {
      txStates[txId] = 'active';
      if (
        !meta.snapshot &&
        (level === 'snapshot_isolation' || level === 'serializable_ssi')
      ) {
        meta.snapshot = buildSnapshot(stepIndex, txStates, txMeta, txId, commitCounter);
      }
    }
    return meta;
  };

  const releaseLocks = (txId: string) => {
    for (let i = locks.length - 1; i >= 0; i--) {
      if (locks[i]?.txId === txId) {
        locks.splice(i, 1);
      }
    }
    waitsFor = waitsFor.filter((w) => w.waiter !== txId && w.holder !== txId);
  };

  const abortTransaction = (txId: string, reason: string) => {
    txStates[txId] = 'aborted';
    const meta = txMeta.get(txId);
    if (meta) meta.abortReason = reason;
    // Mark all versions created by txId as aborted
    for (const chain of Object.values(chains)) {
      for (const v of chain) {
        if (v.xmin === txId) {
          v.abortedByXmin = true;
          v.committedByXmin = false;
        }
        if (v.xmax === txId) {
          v.xmax = null;
        }
      }
    }
    releaseLocks(txId);
  };

  const recordStep = (
    stepIndex: number,
    operation: Operation,
    partial: Omit<
      StepEvent,
      'stepIndex' | 'operation' | 'versionChains' | 'locks' | 'waitsFor' | 'txStates' | 'edges'
    >,
  ) => {
    steps.push({
      stepIndex,
      operation,
      ...partial,
      versionChains: cloneVersions(chains),
      locks: cloneLocks(locks),
      waitsFor: waitsFor.map((w) => ({ ...w })),
      txStates: { ...txStates },
      edges: edges.map((e) => ({ ...e })),
    });
  };

  const lockBased = isLockMode(level);
  const usePredicateLocks = level === 'serializable_2pl';

  // Pending blocked ops for 2PL simulation
  const queue: Operation[] = [...schedule.operations];
  let safetyCounter = 0;

  while (queue.length > 0 && safetyCounter < 200) {
    safetyCounter += 1;
    // Pick first runnable op (not blocked), or first op if all blocked
    const nextIdx = queue.findIndex((op) => {
      const st = txStates[op.txId];
      return st !== 'blocked';
    });
    const op = queue.splice(nextIdx >= 0 ? nextIdx : 0, 1)[0];
    if (!op) break;

    const stepIndex = op.index;
    const newEdges: DependencyEdge[] = [];
    const currentStatus = txStates[op.txId];

    if (currentStatus === 'aborted') {
      recordStep(stepIndex, op, {
        status: 'skipped',
        message: `${op.txId} already aborted — skipping ${op.kind.toUpperCase()}.`,
        newEdges,
      });
      continue;
    }

    if (currentStatus === 'committed') {
      recordStep(stepIndex, op, {
        status: 'skipped',
        message: `${op.txId} already committed — skipping ${op.kind.toUpperCase()}.`,
        newEdges,
      });
      continue;
    }

    if (op.kind === 'begin') {
      const meta = ensureTxStarted(op.txId, stepIndex);
      recordStep(stepIndex, op, {
        status: 'ok',
        snapshot: meta.snapshot ?? undefined,
        message: meta.snapshot
          ? `${op.txId} BEGIN — captured snapshot [committed: ${meta.snapshot.committedTxns.join(', ') || 'none'}].`
          : `${op.txId} BEGIN.`,
        newEdges,
      });
      continue;
    }

    const meta = ensureTxStarted(op.txId, stepIndex);

    if (op.kind === 'abort') {
      abortTransaction(op.txId, 'Explicit abort');
      // Check if any active tx read a dirty write from this aborted tx -> G1a
      for (const reader of dirtyReaders) {
        if (reader.startsWith(`${op.txId}->`)) {
          const [, readerTx, key] = reader.split('->');
          if (readerTx && key) {
            anomalies.push({
              code: 'G1a',
              title: 'Aborted Read (G1a)',
              severity: 'critical',
              transactions: [op.txId, readerTx],
              keys: [key],
              explanation: `${readerTx} read an uncommitted value of "${key}" written by ${op.txId}, which subsequently aborted.`,
              fix: 'Use Read Committed or stronger so transactions can never see uncommitted writes.',
            });
          }
        }
      }
      recordStep(stepIndex, op, {
        status: 'aborted',
        message: `${op.txId} ABORT — rolled back writes and released locks.`,
        newEdges,
      });
      continue;
    }

    if (op.kind === 'commit') {
      // First-Committer-Wins check at commit for SI/SSI (catches concurrent writes that started before either committed)
      if (level === 'snapshot_isolation' || level === 'serializable_ssi') {
        for (const wKey of meta.writtenKeys) {
          const wChain = chains[wKey];
          if (!wChain) continue;
          const committedConflict = wChain.find(
            (v) =>
              v.xmin !== op.txId &&
              v.xmin !== 'T0' &&
              v.committedByXmin &&
              meta.snapshot &&
              !meta.snapshot.committedTxns.includes(v.xmin),
          );
          if (committedConflict) {
            hadConflictAbort = true;
            abortTransaction(op.txId, `Write-write conflict with ${committedConflict.xmin} on ${wKey}`);
            anomalies.push({
              code: 'WW-CONFLICT',
              title: 'Write-Write Conflict (First-Committer-Wins)',
              severity: 'warning',
              transactions: [committedConflict.xmin, op.txId],
              keys: [wKey],
              explanation: `${op.txId} could not commit because ${committedConflict.xmin} already committed a concurrent write to "${wKey}" outside ${op.txId}'s snapshot.`,
              fix: 'Catch the serialization/update conflict error and retry the transaction from a fresh snapshot.',
            });
            recordStep(stepIndex, op, {
              status: 'aborted',
              detectedAnomalyCode: 'WW-CONFLICT',
              message: `${op.txId} COMMIT ABORTED — First-Committer-Wins conflict on "${wKey}" with ${committedConflict.xmin}.`,
              newEdges,
            });
            break;
          }
        }
        if (txStates[op.txId] === 'aborted') {
          continue;
        }
      }

      // For SSI: check if committing this transaction completes a dangerous structure
      if (level === 'serializable_ssi') {
        const activeEdges = edges.filter(
          (e) => txStates[e.from] !== 'aborted' && txStates[e.to] !== 'aborted',
        );
        const committedNow = new Set(
          Object.entries(txStates)
            .filter(([, s]) => s === 'committed')
            .map(([t]) => t),
        );
        committedNow.add(op.txId);

        const tentativeCycles = findCycles(activeEdges, committedNow);
        const dangerous = findDangerousStructures(activeEdges, tentativeCycles);
        const involvesSelf = dangerous.find(
          (d) => d.isCycle && (d.t1 === op.txId || d.pivot === op.txId || d.t3 === op.txId),
        );
        const falsePositiveStruct = dangerous.find(
          (d) =>
            !d.isCycle &&
            (d.t1 === op.txId || d.t3 === op.txId) &&
            txStates[d.pivot] === 'committed',
        );

        if (involvesSelf || falsePositiveStruct) {
          hadSsiAbort = true;
          abortTransaction(op.txId, 'SSI dangerous rw-antidependency structure');
          const ds = involvesSelf ?? falsePositiveStruct!;
          anomalies.push({
            code: 'SSI-ABORT',
            title: ds.isCycle
              ? 'SSI Serialization Failure (40001)'
              : 'SSI Conservative Abort (False Positive)',
            severity: ds.isCycle ? 'info' : 'warning',
            transactions: [ds.t1, ds.pivot, ds.t3],
            keys: Array.from(new Set([ds.edge1.key, ds.edge2.key])),
            explanation: ds.isCycle
              ? `SSI aborted ${op.txId} to prevent a serialization cycle through pivot ${ds.pivot}: ${ds.t1} --rw(${ds.edge1.key})--> ${ds.pivot} --rw(${ds.edge2.key})--> ${ds.t3}.`
              : `SSI conservatively aborted ${op.txId} after detecting two consecutive rw-antidependencies (${ds.t1} --rw--> ${ds.pivot} --rw--> ${ds.t3}) even though no full cycle existed. Retry the transaction safely.`,
            fix: 'Catch SQLSTATE 40001 (serialization_failure) in application code and retry the transaction.',
          });
          recordStep(stepIndex, op, {
            status: 'aborted',
            detectedAnomalyCode: 'SSI-ABORT',
            message: `${op.txId} ABORTED by SSI (SQLSTATE 40001) — dangerous rw-structure detected via pivot ${ds.pivot}.`,
            newEdges,
          });
          continue;
        }
      }

      commitCounter += 1;
      txStates[op.txId] = 'committed';
      meta.commitOrder = commitCounter;
      for (const chain of Object.values(chains)) {
        for (const v of chain) {
          if (v.xmin === op.txId) {
            v.committedByXmin = true;
          }
        }
      }
      releaseLocks(op.txId);

      // Wake up any blocked transactions whose blocker just released
      for (const [txId, st] of Object.entries(txStates)) {
        if (st === 'blocked' && !waitsFor.some((w) => w.waiter === txId)) {
          txStates[txId] = 'active';
        }
      }

      recordStep(stepIndex, op, {
        status: 'ok',
        message: `${op.txId} COMMIT (commit #${commitCounter}) — changes are now durable and visible.`,
        newEdges,
      });
      continue;
    }

    if (op.kind === 'read' && op.key) {
      const key = op.key;

      // 2PL lock acquisition
      if (lockBased) {
        const conflicting = locks.filter(
          (l) => l.key === key && l.txId !== op.txId && l.mode === 'X',
        );
        if (conflicting.length > 0) {
          txStates[op.txId] = 'blocked';
          for (const h of conflicting) {
            if (!waitsFor.some((w) => w.waiter === op.txId && w.holder === h.txId && w.key === key)) {
              waitsFor.push({ waiter: op.txId, holder: h.txId, key });
            }
          }
          const wfgCycles = findWaitForCycles(waitsFor);
          if (wfgCycles.length > 0) {
            hadDeadlock = true;
            const victim = op.txId;
            abortTransaction(victim, 'Deadlock victim');
            anomalies.push({
              code: 'DEADLOCK',
              title: 'Lock Deadlock Detected (WFG Cycle)',
              severity: 'critical',
              transactions: wfgCycles[0] ?? [victim],
              keys: [key],
              explanation: `Wait-for graph cycle ${(wfgCycles[0] ?? [victim]).join(' → ')}. Aborted ${victim} as victim to break the deadlock.`,
              fix: 'Enforce a consistent global lock ordering across transactions (e.g., always lock accounts in ascending ID order).',
            });
            recordStep(stepIndex, op, {
              status: 'deadlock',
              detectedAnomalyCode: 'DEADLOCK',
              message: `${op.txId} R(${key}) DEADLOCK — wait-for cycle detected! Aborting ${victim} as victim.`,
              newEdges,
            });
            // Wake others no longer waiting on victim
            for (const [tid, st] of Object.entries(txStates)) {
              if (st === 'blocked' && !waitsFor.some((w) => w.waiter === tid)) {
                txStates[tid] = 'active';
              }
            }
            continue;
          }

          // Re-queue op after commit/abort events of holder
          queue.unshift(op);
          recordStep(stepIndex, op, {
            status: 'blocked',
            message: `${op.txId} R(${key}) BLOCKED — waiting for X lock held by ${conflicting.map((c) => c.txId).join(', ')}.`,
            newEdges,
          });
          // If no runnable ops remain, break to avoid spin
          const anyRunnable = queue.some((q) => txStates[q.txId] !== 'blocked');
          if (!anyRunnable) {
            hadDeadlock = true;
            break;
          }
          continue;
        }
        if (!locks.some((l) => l.key === key && l.txId === op.txId && (l.mode === 'S' || l.mode === 'X'))) {
          locks.push({ key, mode: 'S', txId: op.txId, grantedAtStep: stepIndex });
        }
      }

      if (level === 'serializable_ssi') {
        if (!locks.some((l) => l.key === key && l.txId === op.txId && l.mode === 'SIREAD')) {
          locks.push({ key, mode: 'SIREAD', txId: op.txId, grantedAtStep: stepIndex });
        }
      }

      // Fresh snapshot for Read Committed
      const activeSnap =
        level === 'read_committed'
          ? buildSnapshot(stepIndex, txStates, txMeta, op.txId, commitCounter)
          : meta.snapshot;

      const chain = chains[key];
      const version = findLatestVisibleVersion(chain, op.txId, level, activeSnap, txStates);
      meta.readKeys.add(key);

      if (version) {
        meta.readVersions.set(key, version.id);

        // Track wr dependency edge
        if (version.xmin !== 'T0' && version.xmin !== op.txId) {
          const added = addEdgeUnique(edges, {
            from: version.xmin,
            to: op.txId,
            type: 'wr',
            key,
            description: `${op.txId} read ${key}=${String(version.value)} written by ${version.xmin}`,
            stepIndex,
          });
          if (added) newEdges.push(added);

          // Check dirty read
          if (!version.committedByXmin && txStates[version.xmin] !== 'committed') {
            dirtyReaders.add(`${version.xmin}->${op.txId}->${key}`);
          }
        }

        // Track rw anti-dependency: if another version was created after this one by another tx
        if (chain) {
          const vIdx = chain.findIndex((c) => c.id === version.id);
          for (let j = vIdx + 1; j < chain.length; j++) {
            const later = chain[j];
            if (later && later.xmin !== op.txId && !later.abortedByXmin && later.xmin !== 'T0') {
              const added = addEdgeUnique(edges, {
                from: op.txId,
                to: later.xmin,
                type: 'rw',
                key,
                description: `${op.txId} read older ${key} (${version.id}) before ${later.xmin} wrote ${later.id}`,
                stepIndex,
              });
              if (added) newEdges.push(added);
            }
          }
        }

        // Detect Non-Repeatable Read (same key read twice, different version!)
        let txReads = nonRepeatableReadSet.get(op.txId);
        if (!txReads) {
          txReads = new Map();
          nonRepeatableReadSet.set(op.txId, txReads);
        }
        const prevVersionId = txReads.get(key);
        let warningCode: AnomalyReport['code'] | undefined;
        let msg = `${op.txId} R(${key}) → ${String(version.value)} (from ${version.xmin}, ${version.id}).`;
        if (prevVersionId && prevVersionId !== version.id) {
          warningCode = 'G-single';
          msg += ' [Non-Repeatable Read: value changed since previous read!]';
        }
        txReads.set(key, version.id);

        if (!version.committedByXmin && version.xmin !== op.txId && version.xmin !== 'T0') {
          warningCode = 'G1b';
          msg += ` [DIRTY READ of uncommitted write by ${version.xmin}!]`;
        }

        recordStep(stepIndex, op, {
          status: warningCode ? 'warning' : 'ok',
          readValue: version.value,
          readVersionId: version.id,
          readFromTxId: version.xmin,
          snapshot: activeSnap ?? undefined,
          detectedAnomalyCode: warningCode,
          message: msg,
          newEdges,
        });
      } else {
        recordStep(stepIndex, op, {
          status: 'ok',
          readValue: null,
          snapshot: activeSnap ?? undefined,
          message: `${op.txId} R(${key}) → null (no visible version).`,
          newEdges,
        });
      }
      continue;
    }

    if (op.kind === 'predicate_read' && op.predicate) {
      hadPredicateRead = true;
      const predicate = op.predicate;
      meta.readPredicates.add(predicate);

      if (usePredicateLocks) {
        if (!locks.some((l) => l.key === predicate && l.txId === op.txId && l.isPredicate)) {
          locks.push({ key: predicate, mode: 'S', txId: op.txId, grantedAtStep: stepIndex, isPredicate: true });
        }
      }
      if (level === 'serializable_ssi') {
        if (!locks.some((l) => l.key === predicate && l.txId === op.txId && l.mode === 'SIREAD')) {
          locks.push({ key: predicate, mode: 'SIREAD', txId: op.txId, grantedAtStep: stepIndex, isPredicate: true });
        }
      }

      const activeSnap =
        level === 'read_committed'
          ? buildSnapshot(stepIndex, txStates, txMeta, op.txId, commitCounter)
          : meta.snapshot;

      const matched: Record<string, ScalarValue> = {};
      for (const [k, chain] of Object.entries(chains)) {
        if (!matchesPredicate(k, predicate)) continue;
        const v = findLatestVisibleVersion(chain, op.txId, level, activeSnap, txStates);
        if (v) {
          matched[k] = v.value;
          meta.readVersions.set(k, v.id);
          if (v.xmin !== 'T0' && v.xmin !== op.txId) {
            const added = addEdgeUnique(edges, {
              from: v.xmin,
              to: op.txId,
              type: 'wr',
              key: k,
              description: `${op.txId} PREAD(${predicate}) matched ${k} written by ${v.xmin}`,
              stepIndex,
            });
            if (added) newEdges.push(added);
          }
        }
      }

      const count = Object.keys(matched).length;
      recordStep(stepIndex, op, {
        status: 'ok',
        readValues: matched,
        snapshot: activeSnap ?? undefined,
        message: `${op.txId} PREAD(${predicate}*) → matched ${count} row(s): {${Object.entries(matched)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(', ')}}.`,
        newEdges,
      });
      continue;
    }

    if ((op.kind === 'write' || op.kind === 'insert') && op.key) {
      const key = op.key;
      const val = op.value ?? null;
      const isInsert = op.kind === 'insert';

      // 2PL lock check (row lock + predicate lock for INSERT)
      if (lockBased) {
        const conflicting = locks.filter((l) => {
          if (l.txId === op.txId) return false;
          if (l.key === key && (l.mode === 'S' || l.mode === 'X')) return true;
          if (isInsert && usePredicateLocks && l.isPredicate && matchesPredicate(key, l.key)) return true;
          return false;
        });

        if (conflicting.length > 0) {
          txStates[op.txId] = 'blocked';
          for (const h of conflicting) {
            if (!waitsFor.some((w) => w.waiter === op.txId && w.holder === h.txId && w.key === key)) {
              waitsFor.push({ waiter: op.txId, holder: h.txId, key });
            }
          }
          const wfgCycles = findWaitForCycles(waitsFor);
          if (wfgCycles.length > 0) {
            hadDeadlock = true;
            const victim = op.txId;
            abortTransaction(victim, 'Deadlock victim');
            anomalies.push({
              code: 'DEADLOCK',
              title: 'Lock Deadlock Detected (WFG Cycle)',
              severity: 'critical',
              transactions: wfgCycles[0] ?? [victim],
              keys: [key],
              explanation: `Wait-for graph cycle ${(wfgCycles[0] ?? [victim]).join(' → ')}. Aborted ${victim} as victim to break the deadlock.`,
              fix: 'Enforce a consistent global lock ordering across transactions (e.g., always lock accounts in ascending ID order).',
            });
            recordStep(stepIndex, op, {
              status: 'deadlock',
              detectedAnomalyCode: 'DEADLOCK',
              message: `${op.txId} ${isInsert ? 'INSERT' : 'W'}(${key}) DEADLOCK — wait-for cycle detected! Aborting ${victim}.`,
              newEdges,
            });
            for (const [tid, st] of Object.entries(txStates)) {
              if (st === 'blocked' && !waitsFor.some((w) => w.waiter === tid)) {
                txStates[tid] = 'active';
              }
            }
            continue;
          }

          queue.unshift(op);
          recordStep(stepIndex, op, {
            status: 'blocked',
            message: `${op.txId} ${isInsert ? 'INSERT' : 'W'}(${key}) BLOCKED — waiting for lock held by ${Array.from(new Set(conflicting.map((c) => c.txId))).join(', ')}.`,
            newEdges,
          });
          const anyRunnable = queue.some((q) => txStates[q.txId] !== 'blocked');
          if (!anyRunnable) {
            hadDeadlock = true;
            break;
          }
          continue;
        }

        // Upgrade S lock or acquire X lock
        const existing = locks.find((l) => l.key === key && l.txId === op.txId && !l.isPredicate);
        if (existing) {
          existing.mode = 'X';
        } else {
          locks.push({ key, mode: 'X', txId: op.txId, grantedAtStep: stepIndex });
        }
      }

      // First-Committer-Wins check for Snapshot Isolation & SSI
      const existingChain = chains[key];
      if (
        (level === 'snapshot_isolation' || level === 'serializable_ssi') &&
        existingChain &&
        meta.snapshot
      ) {
        const concurrentCommit = existingChain.find(
          (v) =>
            v.xmin !== op.txId &&
            v.xmin !== 'T0' &&
            v.committedByXmin &&
            !meta.snapshot!.committedTxns.includes(v.xmin),
        );
        if (concurrentCommit) {
          hadConflictAbort = true;
          abortTransaction(op.txId, `Write-write conflict with ${concurrentCommit.xmin}`);
          anomalies.push({
            code: 'WW-CONFLICT',
            title: 'Write-Write Conflict (First-Committer-Wins)',
            severity: 'warning',
            transactions: [concurrentCommit.xmin, op.txId],
            keys: [key],
            explanation: `${op.txId} attempted to update "${key}" after ${concurrentCommit.xmin} already committed a newer version outside ${op.txId}'s snapshot. ${op.txId} was aborted to prevent a Lost Update.`,
            fix: 'Catch the serialization/update conflict error and retry the transaction from a fresh snapshot.',
          });
          recordStep(stepIndex, op, {
            status: 'aborted',
            detectedAnomalyCode: 'WW-CONFLICT',
            message: `${op.txId} W(${key}, ${String(val)}) ABORTED — First-Committer-Wins conflict with ${concurrentCommit.xmin}.`,
            newEdges,
          });
          continue;
        }
      }

      // Append new tuple version
      if (!chains[key]) {
        chains[key] = [];
      }
      const chain = chains[key]!;
      const prev = chain[chain.length - 1];
      if (prev && prev.xmin !== op.txId && !prev.abortedByXmin && prev.xmin !== 'T0') {
        const added = addEdgeUnique(edges, {
          from: prev.xmin,
          to: op.txId,
          type: 'ww',
          key,
          description: `${op.txId} overwrote ${key} after ${prev.xmin} (${prev.id})`,
          stepIndex,
        });
        if (added) newEdges.push(added);
        prev.xmax = op.txId;
        prev.supersededAtStep = stepIndex;
      }

      const newVersion: TupleVersion = {
        id: `v${versionCounter++}`,
        key,
        value: val,
        xmin: op.txId,
        xmax: null,
        committedByXmin: false,
        abortedByXmin: false,
        createdAtStep: stepIndex,
        isInsert,
      };
      chain.push(newVersion);
      meta.writtenKeys.add(key);

      // Add rw-antidependency edges from any active/committed tx that read an earlier version of this key
      for (const [otherTxId, otherMeta] of txMeta.entries()) {
        if (otherTxId === op.txId || txStates[otherTxId] === 'aborted') continue;
        const readVerId = otherMeta.readVersions.get(key);
        if (readVerId && readVerId !== newVersion.id) {
          const added = addEdgeUnique(edges, {
            from: otherTxId,
            to: op.txId,
            type: 'rw',
            key,
            description: `${otherTxId} read older ${key} (${readVerId}) before ${op.txId} wrote ${newVersion.id}`,
            stepIndex,
          });
          if (added) newEdges.push(added);
        } else if (isInsert) {
          // Check predicate reads for phantom anti-dependency!
          for (const pred of otherMeta.readPredicates) {
            if (matchesPredicate(key, pred)) {
              const added = addEdgeUnique(edges, {
                from: otherTxId,
                to: op.txId,
                type: 'rw',
                key,
                description: `${otherTxId} scanned ${pred}* before ${op.txId} inserted phantom ${key}`,
                stepIndex,
              });
              if (added) newEdges.push(added);
            }
          }
        }
      }

      let warningCode: AnomalyReport['code'] | undefined;
      let msg = `${op.txId} ${isInsert ? 'INSERT' : 'W'}(${key}, ${String(val)}) → created ${newVersion.id}.`;
      if (prev && !prev.committedByXmin && prev.xmin !== op.txId && prev.xmin !== 'T0' && !prev.abortedByXmin) {
        warningCode = 'G0';
        msg += ` [Overwrote uncommitted write by ${prev.xmin}!]`;
      }

      recordStep(stepIndex, op, {
        status: warningCode ? 'warning' : 'ok',
        detectedAnomalyCode: warningCode,
        message: msg,
        newEdges,
      });
    }
  }

  // Final DSG analysis on committed transactions
  const committedSet = new Set(
    Object.entries(txStates)
      .filter(([, s]) => s === 'committed')
      .map(([t]) => t),
  );
  const cycles = findCycles(edges, committedSet);
  const dangerousStructures = findDangerousStructures(edges, cycles);
  const cycleAnomalies = classifyCycleAnomalies(edges, cycles, txStates, hadPredicateRead);

  // Merge cycle anomalies without duplicating existing codes
  const existingKeys = new Set(anomalies.map((a) => `${a.code}:${a.transactions.join(',')}`));
  for (const ca of cycleAnomalies) {
    const k = `${ca.code}:${ca.transactions.join(',')}`;
    if (!existingKeys.has(k)) {
      anomalies.push(ca);
      existingKeys.add(k);
    }
  }

  const finalState = collectFinalState(chains);
  const allCommitted = Object.values(txStates).every((s) => s === 'committed');
  const invariantResult = schedule.invariantCheck && allCommitted
    ? schedule.invariantCheck(finalState)
    : undefined;

  let outcome: import('./types.js').SimulationOutcome = 'committed_clean';
  let summary = 'All transactions committed cleanly with a serializable execution graph.';

  if (hadDeadlock) {
    outcome = 'deadlock';
    summary = 'Lock deadlock detected and resolved by aborting a victim transaction.';
  } else if (hadSsiAbort) {
    outcome = 'aborted_ssi';
    summary = 'SSI aborted a transaction (SQLSTATE 40001) to prevent a dangerous rw-antidependency structure.';
  } else if (hadConflictAbort) {
    outcome = 'aborted_conflict';
    summary = 'First-Committer-Wins aborted a conflicting transaction to prevent a Lost Update.';
  } else if (
    anomalies.some((a) => a.severity === 'critical' || a.severity === 'warning') ||
    (invariantResult && !invariantResult.ok)
  ) {
    outcome = 'anomaly_detected';
    const codes = anomalies.map((a) => a.code).join(', ');
    summary = codes
      ? `Concurrency anomaly detected: ${codes}.`
      : `Invariant violated: ${invariantResult?.detail ?? 'unknown'}.`;
  }

  return {
    scheduleId: schedule.id,
    isolationLevel: level,
    outcome,
    txStates,
    finalState,
    steps,
    edges,
    cycles,
    dangerousStructures,
    anomalies,
    summary,
    invariantResult,
  };
}
