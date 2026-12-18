export type IsolationLevel =
  | 'read_uncommitted'
  | 'read_committed'
  | 'repeatable_read_2pl'
  | 'snapshot_isolation'
  | 'serializable_ssi'
  | 'serializable_2pl';

export interface IsolationLevelMeta {
  id: IsolationLevel;
  label: string;
  shortLabel: string;
  mechanism: 'MVCC' | '2PL';
  sqlStandard: string;
  postgresNote: string;
  mysqlNote: string;
  description: string;
}

export const ISOLATION_LEVELS: readonly IsolationLevelMeta[] = [
  {
    id: 'read_uncommitted',
    label: 'Read Uncommitted',
    shortLabel: 'RU',
    mechanism: 'MVCC',
    sqlStandard: 'ANSI Read Uncommitted',
    postgresNote: 'PG upgrades RU to Read Committed',
    mysqlNote: 'InnoDB allows dirty reads',
    description: 'Reads the latest tuple version even if written by an uncommitted transaction. Permits dirty reads and dirty writes.',
  },
  {
    id: 'read_committed',
    label: 'Read Committed',
    shortLabel: 'RC',
    mechanism: 'MVCC',
    sqlStandard: 'ANSI Read Committed',
    postgresNote: 'Default in PostgreSQL',
    mysqlNote: 'InnoDB default is Repeatable Read',
    description: 'Takes a fresh snapshot before every statement. Only sees committed writes, preventing dirty reads and dirty writes.',
  },
  {
    id: 'repeatable_read_2pl',
    label: 'Repeatable Read (2PL)',
    shortLabel: 'RR-2PL',
    mechanism: '2PL',
    sqlStandard: 'ANSI Repeatable Read',
    postgresNote: 'PG uses MVCC SI instead',
    mysqlNote: 'Closest to lock-based RR',
    description: 'Holds shared (S) and exclusive (X) row locks until commit, preventing non-repeatable reads without predicate/range locks.',
  },
  {
    id: 'snapshot_isolation',
    label: 'Snapshot Isolation',
    shortLabel: 'SI',
    mechanism: 'MVCC',
    sqlStandard: 'Not in ANSI-92',
    postgresNote: 'PostgreSQL REPEATABLE READ',
    mysqlNote: 'Similar to InnoDB RR reads',
    description: 'Each transaction reads from a consistent snapshot taken at start, with First-Committer-Wins on write-write conflicts. Vulnerable to Write Skew.',
  },
  {
    id: 'serializable_ssi',
    label: 'Serializable (SSI)',
    shortLabel: 'SSI',
    mechanism: 'MVCC',
    sqlStandard: 'ANSI Serializable',
    postgresNote: 'PostgreSQL SERIALIZABLE',
    mysqlNote: 'Not supported in InnoDB',
    description: 'Snapshot Isolation augmented with SIREAD predicate locks and dangerous rw-antidependency structure detection (Cahill et al., 2008).',
  },
  {
    id: 'serializable_2pl',
    label: 'Serializable (Strict 2PL)',
    shortLabel: 'S-2PL',
    mechanism: '2PL',
    sqlStandard: 'ANSI Serializable',
    postgresNote: 'Classic textbook model',
    mysqlNote: 'InnoDB gap + next-key locks',
    description: 'Strict two-phase locking with predicate/range locks and wait-for graph deadlock detection. Guarantees conflict serializability.',
  },
] as const;

export const ISOLATION_LEVEL_MAP: Record<IsolationLevel, IsolationLevelMeta> = Object.fromEntries(
  ISOLATION_LEVELS.map((m) => [m.id, m]),
) as Record<IsolationLevel, IsolationLevelMeta>;

export type OpKind =
  | 'begin'
  | 'read'
  | 'write'
  | 'predicate_read'
  | 'insert'
  | 'commit'
  | 'abort';

export type ScalarValue = string | number | boolean | null;

export interface Operation {
  id: string;
  index: number;
  txId: string;
  kind: OpKind;
  key?: string;
  predicate?: string;
  value?: ScalarValue;
  note?: string;
}

export type ScenarioCategory =
  | 'write-skew'
  | 'read-anomaly'
  | 'write-anomaly'
  | 'phantom'
  | 'deadlock'
  | 'ssi-internals';

export interface Schedule {
  id: string;
  name: string;
  category: ScenarioCategory;
  description: string;
  invariantText: string;
  invariantCheck?: (finalState: Record<string, ScalarValue>) => {
    ok: boolean;
    detail: string;
  };
  initialState: Record<string, ScalarValue>;
  operations: Operation[];
  remediation?: {
    summary: string;
    sqlExample: string;
  };
  tags?: string[];
}

export type TxStatus = 'not_started' | 'active' | 'blocked' | 'committed' | 'aborted';

export interface TupleVersion {
  id: string;
  key: string;
  value: ScalarValue;
  xmin: string;
  xmax: string | null;
  committedByXmin: boolean;
  abortedByXmin: boolean;
  createdAtStep: number;
  supersededAtStep?: number;
  isInsert?: boolean;
}

export interface Snapshot {
  takenAtStep: number;
  xmin: number;
  xmax: number;
  committedTxns: string[];
  activeTxns: string[];
}

export type LockMode = 'S' | 'X' | 'SIREAD';

export interface LockEntry {
  key: string;
  mode: LockMode;
  txId: string;
  grantedAtStep: number;
  isPredicate?: boolean;
}

export type EdgeType = 'wr' | 'ww' | 'rw';

export interface DependencyEdge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  key: string;
  description: string;
  stepIndex: number;
}

export type AnomalyCode =
  | 'G0'
  | 'G1a'
  | 'G1b'
  | 'G1c'
  | 'P4'
  | 'G-single'
  | 'G2-item'
  | 'G2'
  | 'DEADLOCK'
  | 'SSI-ABORT'
  | 'WW-CONFLICT';

export interface AnomalyReport {
  code: AnomalyCode;
  title: string;
  severity: 'critical' | 'warning' | 'info';
  transactions: string[];
  keys: string[];
  explanation: string;
  fix: string;
}

export interface DangerousStructure {
  t1: string;
  pivot: string;
  t3: string;
  edge1: DependencyEdge;
  edge2: DependencyEdge;
  isCycle: boolean;
}

export interface StepEvent {
  stepIndex: number;
  operation: Operation;
  status: 'ok' | 'blocked' | 'aborted' | 'deadlock' | 'warning' | 'skipped';
  message: string;
  readValue?: ScalarValue;
  readValues?: Record<string, ScalarValue>;
  readVersionId?: string;
  readFromTxId?: string;
  snapshot?: Snapshot;
  versionChains: Record<string, TupleVersion[]>;
  locks: LockEntry[];
  waitsFor: Array<{ waiter: string; holder: string; key: string }>;
  txStates: Record<string, TxStatus>;
  edges: DependencyEdge[];
  newEdges: DependencyEdge[];
  detectedAnomalyCode?: AnomalyCode;
}

export type SimulationOutcome =
  | 'committed_clean'
  | 'anomaly_detected'
  | 'aborted_conflict'
  | 'aborted_ssi'
  | 'deadlock';

export interface SimulationResult {
  scheduleId: string;
  isolationLevel: IsolationLevel;
  outcome: SimulationOutcome;
  txStates: Record<string, TxStatus>;
  finalState: Record<string, ScalarValue>;
  steps: StepEvent[];
  edges: DependencyEdge[];
  cycles: string[][];
  dangerousStructures: DangerousStructure[];
  anomalies: AnomalyReport[];
  summary: string;
  invariantResult?: {
    ok: boolean;
    detail: string;
  };
}

export interface ComparisonMatrix {
  schedule: Schedule;
  results: Record<IsolationLevel, SimulationResult>;
  safestLevel: IsolationLevel | null;
}
