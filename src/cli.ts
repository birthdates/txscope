#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { analyzeSchedule } from './engine/analyzer.js';
import { formatOperation, parseScheduleDsl } from './engine/parser.js';
import { getScenarioById, SCENARIOS } from './engine/scenarios.js';
import { simulateSchedule } from './engine/simulator.js';
import {
  ISOLATION_LEVELS,
  ISOLATION_LEVEL_MAP,
  type IsolationLevel,
  type Schedule,
  type SimulationOutcome,
} from './engine/types.js';

const COLOR = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

const useColor = process.stdout.isTTY !== false && !process.env['NO_COLOR'];
const c = (code: string, text: string) => (useColor ? `${code}${text}${COLOR.reset}` : text);

function outcomeBadge(outcome: SimulationOutcome): string {
  switch (outcome) {
    case 'committed_clean':
      return c(COLOR.green, 'CLEAN       ');
    case 'anomaly_detected':
      return c(COLOR.red, 'ANOMALY     ');
    case 'aborted_conflict':
      return c(COLOR.yellow, 'ABORT (WW)  ');
    case 'aborted_ssi':
      return c(COLOR.cyan, 'ABORT (SSI) ');
    case 'deadlock':
      return c(COLOR.magenta, 'DEADLOCK    ');
  }
}

function resolveIsolationLevel(input?: string): IsolationLevel {
  if (!input) return 'snapshot_isolation';
  const norm = input.trim().toLowerCase().replace(/-/g, '_');
  const aliases: Record<string, IsolationLevel> = {
    ru: 'read_uncommitted',
    read_uncommitted: 'read_uncommitted',
    rc: 'read_committed',
    read_committed: 'read_committed',
    rr: 'repeatable_read_2pl',
    rr_2pl: 'repeatable_read_2pl',
    repeatable_read_2pl: 'repeatable_read_2pl',
    si: 'snapshot_isolation',
    snapshot: 'snapshot_isolation',
    snapshot_isolation: 'snapshot_isolation',
    ssi: 'serializable_ssi',
    serializable_ssi: 'serializable_ssi',
    s2pl: 'serializable_2pl',
    s_2pl: 'serializable_2pl',
    '2pl': 'serializable_2pl',
    serializable_2pl: 'serializable_2pl',
  };
  const found = aliases[norm];
  if (!found) {
    console.error(c(COLOR.red, `Unknown isolation level "${input}". Valid: ru, rc, rr-2pl, si, ssi, s-2pl`));
    process.exit(1);
  }
  return found;
}

function printHelp() {
  console.log(`
${c(COLOR.bold + COLOR.cyan, 'txscope')} — Database Transaction Isolation & MVCC Anomaly Analyzer

${c(COLOR.bold, 'USAGE')}
  txscope list
  txscope run <scenario-id> [--isolation <level>]
  txscope matrix <scenario-id>
  txscope check <path-to-file.txs> [--isolation <level>]

${c(COLOR.bold, 'ISOLATION LEVELS')}
  ru      Read Uncommitted (MVCC)
  rc      Read Committed (MVCC)
  rr-2pl  Repeatable Read (Lock-based 2PL)
  si      Snapshot Isolation (MVCC, PostgreSQL REPEATABLE READ)
  ssi     Serializable Snapshot Isolation (PostgreSQL SERIALIZABLE)
  s-2pl   Serializable (Strict 2PL with predicate locks)
`);
}

function printList() {
  console.log(c(COLOR.bold, `\nBuilt-in concurrency scenarios (${SCENARIOS.length}):\n`));
  for (const s of SCENARIOS) {
    const tagStr = (s.tags ?? []).map((t) => c(COLOR.dim, `[${t}]`)).join(' ');
    console.log(`  ${c(COLOR.cyan, s.id.padEnd(28))} ${c(COLOR.bold, s.name)} ${tagStr}`);
  }
  console.log('');
}

function printRun(schedule: Schedule, level: IsolationLevel) {
  const res = simulateSchedule(schedule, level);
  const meta = ISOLATION_LEVEL_MAP[level];

  console.log(`\n${c(COLOR.bold + COLOR.cyan, schedule.name)}  ${c(COLOR.dim, `(${meta.label} · ${meta.mechanism})`)}`);
  console.log(c(COLOR.dim, `Invariant: ${schedule.invariantText}`));
  console.log(c(COLOR.dim, '─'.repeat(72)));

  for (const step of res.steps) {
    const idx = String(step.stepIndex + 1).padStart(2, ' ');
    const opStr = `${step.operation.txId}: ${formatOperation(step.operation)}`.padEnd(24);
    const statusColor =
      step.status === 'ok'
        ? COLOR.green
        : step.status === 'warning'
          ? COLOR.yellow
          : step.status === 'aborted' || step.status === 'deadlock'
            ? COLOR.red
            : COLOR.dim;
    console.log(`  ${c(COLOR.dim, `#${idx}`)}  ${c(statusColor, opStr)} ${step.message}`);
  }

  console.log(c(COLOR.dim, '─'.repeat(72)));
  console.log(`  Outcome:   ${outcomeBadge(res.outcome)} ${res.summary}`);
  if (res.edges.length > 0) {
    console.log(`  DSG Edges: ${res.edges.map((e) => `${e.from} --${e.type}(${e.key})--> ${e.to}`).join('  |  ')}`);
  }
  if (res.cycles.length > 0) {
    console.log(`  Cycles:    ${c(COLOR.red, res.cycles.map((cy) => [...cy, cy[0]].join(' → ')).join('  ;  '))}`);
  }
  if (res.anomalies.length > 0) {
    console.log(`\n  ${c(COLOR.bold, 'Detected Findings:')}`);
    for (const a of res.anomalies) {
      const col = a.severity === 'critical' ? COLOR.red : a.severity === 'warning' ? COLOR.yellow : COLOR.cyan;
      console.log(`    ${c(col, `[${a.code}]`)} ${c(COLOR.bold, a.title)} — ${a.explanation}`);
    }
  }
  if (res.invariantResult) {
    const col = res.invariantResult.ok ? COLOR.green : COLOR.red;
    console.log(`  Invariant: ${c(col, res.invariantResult.detail)}`);
  }
  console.log('');
}

function printMatrix(schedule: Schedule) {
  const matrix = analyzeSchedule(schedule);
  console.log(`\n${c(COLOR.bold + COLOR.cyan, schedule.name)} — Isolation Compatibility Matrix\n`);
  console.log(`  ${c(COLOR.bold, 'Level'.padEnd(28))} ${c(COLOR.bold, 'Outcome'.padEnd(13))} ${c(COLOR.bold, 'Findings')}`);
  console.log(c(COLOR.dim, '  ' + '─'.repeat(72)));

  for (const levelMeta of ISOLATION_LEVELS) {
    const r = matrix.results[levelMeta.id];
    const codes = r.anomalies.map((a) => a.code).join(', ');
    const invFail = r.invariantResult && !r.invariantResult.ok ? 'INVARIANT VIOLATED' : '';
    const detail = [codes, invFail].filter(Boolean).join(' · ') || 'Serializable';
    console.log(`  ${levelMeta.label.padEnd(28)} ${outcomeBadge(r.outcome)} ${detail}`);
  }

  console.log('');
  if (matrix.safestLevel) {
    console.log(`  ${c(COLOR.green, 'Minimum safe level:')} ${c(COLOR.bold, ISOLATION_LEVEL_MAP[matrix.safestLevel].label)}`);
  }
  console.log('');
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'list') {
    printList();
    return;
  }

  const isoFlagIdx = args.findIndex((a) => a === '--isolation' || a === '-i');
  const isoValue = isoFlagIdx >= 0 ? args[isoFlagIdx + 1] : undefined;

  if (cmd === 'run') {
    const id = args[1];
    if (!id) {
      console.error(c(COLOR.red, 'Missing scenario ID. Run "txscope list" to view scenarios.'));
      process.exit(1);
    }
    const scenario = getScenarioById(id);
    if (!scenario) {
      console.error(c(COLOR.red, `Scenario "${id}" not found.`));
      process.exit(1);
    }
    printRun(scenario, resolveIsolationLevel(isoValue));
    return;
  }

  if (cmd === 'matrix') {
    const id = args[1];
    if (!id) {
      console.error(c(COLOR.red, 'Missing scenario ID.'));
      process.exit(1);
    }
    const scenario = getScenarioById(id);
    if (!scenario) {
      console.error(c(COLOR.red, `Scenario "${id}" not found.`));
      process.exit(1);
    }
    printMatrix(scenario);
    return;
  }

  if (cmd === 'check') {
    const filePath = args[1];
    if (!filePath) {
      console.error(c(COLOR.red, 'Missing .txs file path.'));
      process.exit(1);
    }
    const content = readFileSync(filePath, 'utf8');
    const parsed = parseScheduleDsl(content, filePath);
    if (!parsed.schedule) {
      console.error(c(COLOR.red, `Parse errors in ${filePath}:`));
      for (const err of parsed.errors) {
        console.error(`  Line ${err.line}: ${err.message}`);
      }
      process.exit(1);
    }
    if (isoValue) {
      printRun(parsed.schedule, resolveIsolationLevel(isoValue));
    } else {
      printMatrix(parsed.schedule);
    }
    return;
  }

  console.error(c(COLOR.red, `Unknown command "${cmd}".`));
  printHelp();
  process.exit(1);
}

main();
