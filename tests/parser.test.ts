import { describe, expect, it } from 'vitest';
import { formatScheduleToDsl, parseScheduleDsl } from '../src/engine/parser.js';

describe('schedule DSL parser', () => {
  it('parses metadata, chained operations, and scalar types', () => {
    const src = `
      # sample comment
      NAME Bank Skew
      INVARIANT checking + savings >= 0
      INIT checking=100, active=true, label="main"
      T1: BEGIN; R(checking); W(checking, -50); COMMIT
      T2: BEGIN; PREAD(room_); INSERT(room_1, "ok"); ABORT
    `;
    const result = parseScheduleDsl(src);
    expect(result.errors).toEqual([]);
    expect(result.schedule).not.toBeNull();
    expect(result.schedule!.name).toBe('Bank Skew');
    expect(result.schedule!.initialState).toEqual({
      checking: 100,
      active: true,
      label: 'main',
    });
    expect(result.schedule!.operations).toHaveLength(8);
    expect(result.schedule!.operations[2]).toMatchObject({
      txId: 'T1',
      kind: 'write',
      key: 'checking',
      value: -50,
    });
    expect(result.schedule!.operations[5]).toMatchObject({
      txId: 'T2',
      kind: 'predicate_read',
      predicate: 'room_',
    });
    expect(result.schedule!.operations[6]).toMatchObject({
      txId: 'T2',
      kind: 'insert',
      key: 'room_1',
      value: 'ok',
    });
  });

  it('round-trips formatted DSL cleanly', () => {
    const src = `
NAME Round Trip
INVARIANT x >= 0
INIT x=10
T1: BEGIN
T1: R(x)
T1: W(x, 20)
T1: COMMIT
`;
    const first = parseScheduleDsl(src);
    expect(first.schedule).not.toBeNull();
    const formatted = formatScheduleToDsl(first.schedule!);
    const second = parseScheduleDsl(formatted);
    expect(second.errors).toEqual([]);
    expect(second.schedule!.operations.length).toBe(first.schedule!.operations.length);
  });

  it('reports syntax errors with line numbers', () => {
    const bad = `
INIT broken_pair
T1: UNKNOWN(x)
no colon here
`;
    const res = parseScheduleDsl(bad);
    expect(res.schedule).toBeNull();
    expect(res.errors.length).toBe(3);
    expect(res.errors[0]?.line).toBe(2);
    expect(res.errors[1]?.line).toBe(3);
    expect(res.errors[2]?.line).toBe(4);
  });
});
