import { describe, expect, it } from 'vitest';
import {
  addEdgeUnique,
  classifyCycleAnomalies,
  findCycles,
  findDangerousStructures,
} from '../src/engine/graph.js';
import type { DependencyEdge } from '../src/engine/types.js';

describe('Adya DSG graph utilities', () => {
  it('deduplicates self-edges and T0 edges', () => {
    const edges: DependencyEdge[] = [];
    expect(
      addEdgeUnique(edges, { from: 'T0', to: 'T1', type: 'wr', key: 'x', description: '', stepIndex: 0 }),
    ).toBeNull();
    expect(
      addEdgeUnique(edges, { from: 'T1', to: 'T1', type: 'ww', key: 'x', description: '', stepIndex: 0 }),
    ).toBeNull();
    expect(
      addEdgeUnique(edges, { from: 'T1', to: 'T2', type: 'rw', key: 'x', description: '', stepIndex: 1 }),
    ).not.toBeNull();
    expect(
      addEdgeUnique(edges, { from: 'T1', to: 'T2', type: 'rw', key: 'x', description: '', stepIndex: 2 }),
    ).toBeNull();
    expect(edges).toHaveLength(1);
  });

  it('detects canonicalized directed cycles', () => {
    const edges: DependencyEdge[] = [];
    addEdgeUnique(edges, { from: 'T2', to: 'T1', type: 'rw', key: 'a', description: '', stepIndex: 0 });
    addEdgeUnique(edges, { from: 'T1', to: 'T2', type: 'rw', key: 'b', description: '', stepIndex: 1 });
    const cycles = findCycles(edges);
    expect(cycles).toEqual([['T1', 'T2']]);
  });

  it('detects SSI dangerous rw-antidependency structures without cycles', () => {
    const edges: DependencyEdge[] = [];
    addEdgeUnique(edges, { from: 'T1', to: 'T2', type: 'rw', key: 'a', description: '', stepIndex: 0 });
    addEdgeUnique(edges, { from: 'T2', to: 'T3', type: 'rw', key: 'b', description: '', stepIndex: 1 });
    const cycles = findCycles(edges);
    expect(cycles).toEqual([]);
    const dangerous = findDangerousStructures(edges, cycles);
    expect(dangerous).toHaveLength(1);
    expect(dangerous[0]?.pivot).toBe('T2');
    expect(dangerous[0]?.isCycle).toBe(false);
  });

  it('classifies G2-item write skew accurately', () => {
    const edges: DependencyEdge[] = [];
    addEdgeUnique(edges, { from: 'T1', to: 'T2', type: 'rw', key: 'alice', description: '', stepIndex: 0 });
    addEdgeUnique(edges, { from: 'T2', to: 'T1', type: 'rw', key: 'bob', description: '', stepIndex: 1 });
    const reports = classifyCycleAnomalies(
      edges,
      [['T1', 'T2']],
      { T1: 'committed', T2: 'committed' },
      false,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]?.code).toBe('G2-item');
  });
});
