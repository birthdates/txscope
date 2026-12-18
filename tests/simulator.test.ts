import { describe, expect, it } from 'vitest';
import { analyzeSchedule } from '../src/engine/analyzer.js';
import { getScenarioById, SCENARIOS } from '../src/engine/scenarios.js';
import { simulateSchedule } from '../src/engine/simulator.js';
import { ISOLATION_LEVELS } from '../src/engine/types.js';

describe('MVCC & Strict 2PL simulator', () => {
  it('reproduces G2-item write skew under Snapshot Isolation and prevents it under SSI', () => {
    const scenario = getScenarioById('on-call-write-skew')!;
    const si = simulateSchedule(scenario, 'snapshot_isolation');
    expect(si.outcome).toBe('anomaly_detected');
    expect(si.anomalies.some((a) => a.code === 'G2-item')).toBe(true);
    expect(si.invariantResult?.ok).toBe(false);

    const ssi = simulateSchedule(scenario, 'serializable_ssi');
    expect(ssi.outcome).toBe('aborted_ssi');
    expect(ssi.anomalies.some((a) => a.code === 'SSI-ABORT')).toBe(true);
  });

  it('prevents Lost Update (P4) via First-Committer-Wins under Snapshot Isolation', () => {
    const scenario = getScenarioById('lost-inventory-update')!;
    const rc = simulateSchedule(scenario, 'read_committed');
    expect(rc.outcome).toBe('anomaly_detected');
    expect(rc.anomalies.some((a) => a.code === 'P4')).toBe(true);

    const si = simulateSchedule(scenario, 'snapshot_isolation');
    expect(si.outcome).toBe('aborted_conflict');
    expect(si.finalState['stock']).toBe(9);
  });

  it('detects Read Skew (G-single) under Read Committed and eliminates it under Snapshot Isolation', () => {
    const scenario = getScenarioById('bank-transfer-read-skew')!;
    const rc = simulateSchedule(scenario, 'read_committed');
    expect(rc.outcome).toBe('anomaly_detected');
    expect(rc.anomalies.some((a) => a.code === 'G-single')).toBe(true);

    const si = simulateSchedule(scenario, 'snapshot_isolation');
    const t1SecondRead = si.steps.find(
      (s) => s.operation.txId === 'T1' && s.operation.key === 'acct_b',
    );
    expect(t1SecondRead?.readValue).toBe(500);
  });

  it('catches Dirty Read (G1a) of aborted refund only at Read Uncommitted', () => {
    const scenario = getScenarioById('dirty-read-aborted-refund')!;
    const ru = simulateSchedule(scenario, 'read_uncommitted');
    expect(ru.outcome).toBe('anomaly_detected');
    expect(ru.anomalies.some((a) => a.code === 'G1a' || a.code === 'G1b')).toBe(true);

    const rc = simulateSchedule(scenario, 'read_committed');
    expect(rc.outcome).toBe('committed_clean');
  });

  it('distinguishes RR-2PL from Strict 2PL on phantom room bookings', () => {
    const scenario = getScenarioById('phantom-room-booking')!;
    const rr2pl = simulateSchedule(scenario, 'repeatable_read_2pl');
    expect(rr2pl.outcome).toBe('anomaly_detected');
    expect(rr2pl.anomalies.some((a) => a.code === 'G2')).toBe(true);

    const s2pl = simulateSchedule(scenario, 'serializable_2pl');
    expect(s2pl.outcome).toBe('deadlock');
  });

  it('detects wait-for graph deadlock under Strict 2PL', () => {
    const scenario = getScenarioById('strict-2pl-deadlock')!;
    const res = simulateSchedule(scenario, 'serializable_2pl');
    expect(res.outcome).toBe('deadlock');
    expect(res.anomalies.some((a) => a.code === 'DEADLOCK')).toBe(true);
  });

  it('demonstrates SSI conservative false-positive abort on non-cyclic rw chain', () => {
    const scenario = getScenarioById('ssi-false-positive-chain')!;
    const si = simulateSchedule(scenario, 'snapshot_isolation');
    expect(si.outcome).toBe('committed_clean');
    expect(si.cycles).toHaveLength(0);

    const ssi = simulateSchedule(scenario, 'serializable_ssi');
    expect(ssi.outcome).toBe('aborted_ssi');
    expect(ssi.anomalies).toHaveLength(1);
  });

  it('analyzes every built-in scenario across all 6 isolation levels without errors', () => {
    for (const scenario of SCENARIOS) {
      const matrix = analyzeSchedule(scenario);
      for (const level of ISOLATION_LEVELS) {
        const result = matrix.results[level.id];
        expect(result.scheduleId).toBe(scenario.id);
        expect(result.steps.length).toBeGreaterThan(0);
      }
    }
  });
});
