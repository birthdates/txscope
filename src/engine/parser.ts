import type { OpKind, Operation, ScalarValue, Schedule } from './types.js';

export interface ParseError {
  line: number;
  message: string;
  raw: string;
}

export interface ParseResult {
  schedule: Schedule | null;
  errors: ParseError[];
}

function parseScalar(raw: string): ScalarValue {
  const trimmed = raw.trim();
  if (trimmed === 'null' || trimmed === 'NULL') return null;
  if (trimmed === 'true' || trimmed === 'TRUE') return true;
  if (trimmed === 'false' || trimmed === 'FALSE') return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const num = Number(trimmed);
  if (trimmed !== '' && !Number.isNaN(num)) return num;
  return trimmed;
}

function formatScalar(val: ScalarValue | undefined): string {
  if (val === undefined || val === null) return 'null';
  if (typeof val === 'string') return `"${val}"`;
  return String(val);
}

/**
 * Parse a human-readable concurrent transaction schedule (.txs DSL).
 *
 * Supported syntax:
 *   # Comment
 *   NAME My Schedule
 *   INIT checking=100, savings=100
 *   INVARIANT checking + savings >= 0
 *   T1: BEGIN
 *   T1: R(checking)
 *   T1: W(checking, 0)
 *   T1: PREAD(booking_)
 *   T1: INSERT(booking_3, "occupied")
 *   T1: COMMIT
 *   T1: ABORT
 *
 * Multiple operations can be chained on a single line with semicolons:
 *   T1: BEGIN; R(x); W(x, 42); COMMIT
 */
export function parseScheduleDsl(source: string, fallbackId = 'custom'): ParseResult {
  const lines = source.split(/\r?\n/);
  const errors: ParseError[] = [];
  const initialState: Record<string, ScalarValue> = {};
  const operations: Operation[] = [];
  let name = 'Custom Schedule';
  let description = 'User-defined concurrent transaction schedule.';
  let invariantText = 'No explicit invariant specified.';

  lines.forEach((rawLine, idx) => {
    const lineNum = idx + 1;
    const stripped = rawLine.replace(/(#|\/\/).*$/, '').trim();
    if (!stripped) return;

    const upper = stripped.toUpperCase();
    if (upper.startsWith('NAME ')) {
      name = stripped.slice(5).trim();
      return;
    }
    if (upper.startsWith('DESC ') || upper.startsWith('DESCRIPTION ')) {
      description = stripped.replace(/^(DESC|DESCRIPTION)\s+/i, '').trim();
      return;
    }
    if (upper.startsWith('INVARIANT ')) {
      invariantText = stripped.slice(10).trim();
      return;
    }
    if (upper.startsWith('INIT ')) {
      const body = stripped.slice(5).trim();
      const pairs = body.split(',').map((s) => s.trim()).filter(Boolean);
      for (const pair of pairs) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1) {
          errors.push({ line: lineNum, message: `Invalid INIT pair "${pair}". Expected key=value.`, raw: rawLine });
          continue;
        }
        const key = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (!key) {
          errors.push({ line: lineNum, message: `Missing key in INIT pair "${pair}".`, raw: rawLine });
          continue;
        }
        initialState[key] = parseScalar(val);
      }
      return;
    }

    const colonIdx = stripped.indexOf(':');
    if (colonIdx === -1) {
      errors.push({
        line: lineNum,
        message: 'Expected "<TxId>: <Operation>" or directive (NAME, INIT, INVARIANT).',
        raw: rawLine,
      });
      return;
    }

    const txId = stripped.slice(0, colonIdx).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(txId)) {
      errors.push({ line: lineNum, message: `Invalid transaction id "${txId}".`, raw: rawLine });
      return;
    }

    const opList = stripped
      .slice(colonIdx + 1)
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

    if (opList.length === 0) {
      errors.push({ line: lineNum, message: `No operation specified for transaction ${txId}.`, raw: rawLine });
      return;
    }

    for (const opRaw of opList) {
      const parsed = parseOperation(txId, opRaw, operations.length);
      if ('error' in parsed) {
        errors.push({ line: lineNum, message: parsed.error, raw: rawLine });
      } else {
        operations.push(parsed.op);
      }
    }
  });

  if (operations.length === 0 && errors.length === 0) {
    errors.push({ line: 1, message: 'Schedule contains no operations.', raw: '' });
  }

  if (errors.length > 0) {
    return { schedule: null, errors };
  }

  // Ensure any referenced keys not in INIT exist with null only if read before insert
  return {
    schedule: {
      id: fallbackId,
      name,
      category: 'write-skew',
      description,
      invariantText,
      initialState,
      operations,
      tags: ['custom'],
    },
    errors: [],
  };
}

function parseOperation(
  txId: string,
  opRaw: string,
  index: number,
): { op: Operation } | { error: string } {
  const id = `op-${index}`;
  const upper = opRaw.toUpperCase();

  if (upper === 'BEGIN' || upper === 'START') {
    return { op: { id, index, txId, kind: 'begin' } };
  }
  if (upper === 'COMMIT' || upper === 'C') {
    return { op: { id, index, txId, kind: 'commit' } };
  }
  if (upper === 'ABORT' || upper === 'ROLLBACK' || upper === 'A') {
    return { op: { id, index, txId, kind: 'abort' } };
  }

  const fnMatch = /^([A-Za-z_]+)\s*\((.*)\)$/.exec(opRaw);
  if (!fnMatch) {
    return { error: `Unrecognized operation "${opRaw}".` };
  }

  const fnName = (fnMatch[1] ?? '').toUpperCase();
  const argStr = (fnMatch[2] ?? '').trim();

  if (fnName === 'R' || fnName === 'READ') {
    if (!argStr) return { error: `Missing key in ${opRaw}.` };
    return { op: { id, index, txId, kind: 'read', key: argStr } };
  }

  if (fnName === 'PREAD' || fnName === 'RANGE' || fnName === 'SCAN') {
    if (!argStr) return { error: `Missing prefix/predicate in ${opRaw}.` };
    return { op: { id, index, txId, kind: 'predicate_read', predicate: argStr } };
  }

  if (fnName === 'W' || fnName === 'WRITE' || fnName === 'INSERT' || fnName === 'INS') {
    const commaIdx = argStr.indexOf(',');
    if (commaIdx === -1) {
      return { error: `Expected key,value in ${opRaw}.` };
    }
    const key = argStr.slice(0, commaIdx).trim();
    const rawVal = argStr.slice(commaIdx + 1).trim();
    if (!key) return { error: `Missing key in ${opRaw}.` };
    const kind: OpKind = fnName === 'INSERT' || fnName === 'INS' ? 'insert' : 'write';
    return { op: { id, index, txId, kind, key, value: parseScalar(rawVal) } };
  }

  return { error: `Unknown operation "${fnName}". Supported: BEGIN, R, W, PREAD, INSERT, COMMIT, ABORT.` };
}

export function formatOperation(op: Operation): string {
  switch (op.kind) {
    case 'begin':
      return 'BEGIN';
    case 'commit':
      return 'COMMIT';
    case 'abort':
      return 'ABORT';
    case 'read':
      return `R(${op.key})`;
    case 'predicate_read':
      return `PREAD(${op.predicate})`;
    case 'write':
      return `W(${op.key}, ${formatScalar(op.value)})`;
    case 'insert':
      return `INSERT(${op.key}, ${formatScalar(op.value)})`;
  }
}

export function formatScheduleToDsl(schedule: Schedule): string {
  const lines: string[] = [];
  lines.push(`NAME ${schedule.name}`);
  lines.push(`INVARIANT ${schedule.invariantText}`);
  const initEntries = Object.entries(schedule.initialState);
  if (initEntries.length > 0) {
    lines.push(
      `INIT ${initEntries.map(([k, v]) => `${k}=${formatScalar(v)}`).join(', ')}`,
    );
  }
  lines.push('');
  for (const op of schedule.operations) {
    lines.push(`${op.txId}: ${formatOperation(op)}`);
  }
  return lines.join('\n');
}
