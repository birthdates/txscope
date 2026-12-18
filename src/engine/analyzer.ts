import { simulateSchedule } from './simulator.js';
import {
  ISOLATION_LEVELS,
  type ComparisonMatrix,
  type IsolationLevel,
  type Schedule,
  type SimulationResult,
} from './types.js';

const SAFETY_ORDER: IsolationLevel[] = [
  'read_uncommitted',
  'read_committed',
  'repeatable_read_2pl',
  'snapshot_isolation',
  'serializable_ssi',
  'serializable_2pl',
];

/**
 * Evaluate a schedule across every supported isolation level simultaneously
 * and identify the weakest level that executes without unmitigated anomalies.
 */
export function analyzeSchedule(schedule: Schedule): ComparisonMatrix {
  const results = {} as Record<IsolationLevel, SimulationResult>;

  for (const level of ISOLATION_LEVELS) {
    results[level.id] = simulateSchedule(schedule, level.id);
  }

  let safestLevel: IsolationLevel | null = null;
  for (const levelId of SAFETY_ORDER) {
    const res = results[levelId];
    if (
      res.outcome === 'committed_clean' ||
      res.outcome === 'aborted_conflict' ||
      res.outcome === 'aborted_ssi'
    ) {
      safestLevel = levelId;
      break;
    }
  }

  return {
    schedule,
    results,
    safestLevel,
  };
}
