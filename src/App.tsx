import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  GitBranch,
  Layers,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  SkipForward,
  Terminal,
} from 'lucide-react';
import { DsgGraph } from './components/DsgGraph.js';
import { MvccChains } from './components/MvccChains.js';
import { analyzeSchedule } from './engine/analyzer.js';
import { findCycles } from './engine/graph.js';
import {
  formatOperation,
  formatScheduleToDsl,
  parseScheduleDsl,
} from './engine/parser.js';
import { SCENARIOS } from './engine/scenarios.js';
import {
  ISOLATION_LEVELS,
  ISOLATION_LEVEL_MAP,
  type IsolationLevel,
  type Schedule,
  type SimulationOutcome,
} from './engine/types.js';

const TX_COLORS = ['#60a5fa', '#c084fc', '#34d399', '#fbbf24', '#f472b6'];

function outcomeMeta(outcome: SimulationOutcome) {
  switch (outcome) {
    case 'committed_clean':
      return { label: 'Serializable / Clean', cls: 'outcome-clean', color: 'var(--green)' };
    case 'anomaly_detected':
      return { label: 'Anomaly Detected', cls: 'outcome-anomaly', color: 'var(--rose)' };
    case 'aborted_conflict':
      return { label: 'Aborted (WW Conflict)', cls: 'outcome-abort-ww', color: 'var(--amber)' };
    case 'aborted_ssi':
      return { label: 'Aborted (SSI 40001)', cls: 'outcome-abort-ssi', color: 'var(--cyan)' };
    case 'deadlock':
      return { label: 'Deadlock Detected', cls: 'outcome-deadlock', color: 'var(--purple)' };
  }
}

export function App() {
  const [selectedId, setSelectedId] = useState<string>(SCENARIOS[0]!.id);
  const [customSchedule, setCustomSchedule] = useState<Schedule | null>(null);
  const [isolation, setIsolation] = useState<IsolationLevel>('snapshot_isolation');
  const [activeTab, setActiveTab] = useState<'timeline' | 'dsl'>('timeline');
  const [dslText, setDslText] = useState<string>(() => formatScheduleToDsl(SCENARIOS[0]!));
  const [dslErrors, setDslErrors] = useState<string[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [copied, setCopied] = useState(false);

  const activeSchedule = useMemo<Schedule>(() => {
    if (selectedId === '__custom__' && customSchedule) return customSchedule;
    return SCENARIOS.find((s) => s.id === selectedId) ?? SCENARIOS[0]!;
  }, [selectedId, customSchedule]);

  const matrix = useMemo(() => analyzeSchedule(activeSchedule), [activeSchedule]);
  const sim = matrix.results[isolation];

  const maxStep = Math.max(0, sim.steps.length - 1);
  const [stepCursor, setStepCursor] = useState<number>(maxStep);

  useEffect(() => {
    setStepCursor(Math.max(0, sim.steps.length - 1));
    setIsPlaying(false);
  }, [activeSchedule.id, isolation, sim.steps.length]);

  useEffect(() => {
    if (!isPlaying) return;
    if (stepCursor >= maxStep) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setStepCursor((prev) => Math.min(maxStep, prev + 1));
    }, 680);
    return () => window.clearTimeout(timer);
  }, [isPlaying, stepCursor, maxStep]);

  const currentStep = sim.steps[stepCursor] ?? sim.steps[sim.steps.length - 1];

  const txIds = useMemo(() => {
    const seen = new Set<string>();
    for (const op of activeSchedule.operations) seen.add(op.txId);
    return Array.from(seen);
  }, [activeSchedule]);

  const liveCycles = useMemo(() => {
    if (!currentStep) return [];
    const committed = new Set(
      Object.entries(currentStep.txStates)
        .filter(([, st]) => st === 'committed')
        .map(([t]) => t),
    );
    if (stepCursor === maxStep) return sim.cycles;
    return findCycles(currentStep.edges, committed.size >= 2 ? committed : undefined);
  }, [currentStep, stepCursor, maxStep, sim.cycles]);

  const handleSelectScenario = (id: string) => {
    const found = SCENARIOS.find((s) => s.id === id);
    if (!found) return;
    setSelectedId(id);
    setDslText(formatScheduleToDsl(found));
    setDslErrors([]);
    setActiveTab('timeline');
  };

  const handleApplyDsl = () => {
    const parsed = parseScheduleDsl(dslText, `custom-${Date.now()}`);
    if (!parsed.schedule) {
      setDslErrors(parsed.errors.map((e) => `Line ${e.line}: ${e.message}`));
      return;
    }
    setDslErrors([]);
    setCustomSchedule(parsed.schedule);
    setSelectedId('__custom__');
    setActiveTab('timeline');
  };

  const handleDownloadDsl = () => {
    const blob = new Blob([formatScheduleToDsl(activeSchedule)], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeSchedule.id}.txs`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(sim, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  const levelMeta = ISOLATION_LEVEL_MAP[isolation];
  const badge = outcomeMeta(sim.outcome);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Database size={18} />
          </div>
          <div>
            <span className="brand-title">txscope</span>
            <span className="brand-sub">Transaction Isolation &amp; MVCC Analyzer</span>
          </div>
        </div>

        <div className="topbar-controls">
          <select
            className="select-input"
            value={selectedId === '__custom__' ? '__custom__' : selectedId}
            onChange={(e) => {
              if (e.target.value !== '__custom__') handleSelectScenario(e.target.value);
            }}
            aria-label="Select concurrency scenario"
          >
            {customSchedule && (
              <option value="__custom__">Custom: {customSchedule.name}</option>
            )}
            {SCENARIOS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          <button className="btn" onClick={handleDownloadDsl} title="Export .txs schedule">
            <Download size={14} /> Export .txs
          </button>
          <button className="btn" onClick={handleCopyJson} title="Copy simulation JSON trace">
            <Copy size={14} /> {copied ? 'Copied!' : 'Copy Trace'}
          </button>
        </div>
      </header>

      <main className="workspace">
        {/* Scenario Banner */}
        <section className="scenario-banner">
          <div className="scenario-meta">
            <h1>
              {activeSchedule.name}
              {(activeSchedule.tags ?? []).map((t) => (
                <span key={t} className="tag">
                  {t}
                </span>
              ))}
            </h1>
            <p>{activeSchedule.description}</p>
            <div className="invariant-pill">
              <strong style={{ color: 'var(--text)' }}>Invariant:</strong>
              <span>{activeSchedule.invariantText}</span>
              {sim.invariantResult && (
                <span
                  style={{
                    color: sim.invariantResult.ok ? 'var(--green)' : 'var(--rose)',
                    fontWeight: 600,
                    marginLeft: 6,
                  }}
                >
                  {sim.invariantResult.ok ? '✓ Held' : '✗ Violated'}
                </span>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
            <span className={`outcome-pill ${badge.cls}`}>
              {sim.outcome === 'committed_clean' ? (
                <CheckCircle2 size={14} />
              ) : sim.outcome === 'anomaly_detected' ? (
                <AlertTriangle size={14} />
              ) : (
                <ShieldAlert size={14} />
              )}
              {badge.label}
            </span>
            <span style={{ fontSize: 12, color: 'var(--text-dim)', fontFamily: 'var(--mono)' }}>
              {levelMeta.label} ({levelMeta.mechanism}) · {levelMeta.postgresNote}
            </span>
          </div>
        </section>

        {/* Isolation Level Compatibility Matrix */}
        <section className="matrix-grid" aria-label="Isolation level comparison matrix">
          {ISOLATION_LEVELS.map((meta) => {
            const res = matrix.results[meta.id];
            const m = outcomeMeta(res.outcome);
            const findings = res.anomalies.map((a) => a.code).join(', ');
            const isSafest = matrix.safestLevel === meta.id;
            return (
              <button
                key={meta.id}
                className={`matrix-card ${isolation === meta.id ? 'active' : ''}`}
                onClick={() => setIsolation(meta.id)}
              >
                <div className="matrix-card-top">
                  <span className="matrix-label">{meta.shortLabel}</span>
                  <span className="matrix-mech">{meta.mechanism}</span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{meta.label}</div>
                <div className="matrix-status" style={{ color: m.color }}>
                  {res.outcome === 'committed_clean'
                    ? '✓ CLEAN'
                    : res.outcome === 'anomaly_detected'
                      ? `✗ ${findings || 'ANOMALY'}`
                      : res.outcome === 'aborted_conflict'
                        ? '⚠ ABORT (WW)'
                        : res.outcome === 'aborted_ssi'
                          ? '◆ ABORT (SSI)'
                          : '↻ DEADLOCK'}
                </div>
                <div className="matrix-note">
                  {isSafest ? '★ Minimum safe level' : meta.postgresNote}
                </div>
              </button>
            );
          })}
        </section>

        {/* Timeline & DSL Editor Panel */}
        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Layers size={14} /> Concurrent Schedule Execution
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              {activeTab === 'timeline' && (
                <div className="playback-bar">
                  <button
                    className="btn btn-icon"
                    onClick={() => {
                      setIsPlaying(false);
                      setStepCursor(0);
                    }}
                    title="Reset to first step"
                  >
                    <RotateCcw size={14} />
                  </button>
                  <button
                    className="btn btn-icon"
                    disabled={stepCursor <= 0}
                    onClick={() => {
                      setIsPlaying(false);
                      setStepCursor((s) => Math.max(0, s - 1));
                    }}
                    title="Previous step"
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <button
                    className="btn btn-primary"
                    onClick={() => {
                      if (stepCursor >= maxStep) setStepCursor(0);
                      setIsPlaying((p) => !p);
                    }}
                  >
                    {isPlaying ? <Pause size={13} /> : <Play size={13} />}
                    {isPlaying ? 'Pause' : 'Play'}
                  </button>
                  <button
                    className="btn btn-icon"
                    disabled={stepCursor >= maxStep}
                    onClick={() => {
                      setIsPlaying(false);
                      setStepCursor((s) => Math.min(maxStep, s + 1));
                    }}
                    title="Next step"
                  >
                    <ChevronRight size={14} />
                  </button>
                  <button
                    className="btn btn-icon"
                    disabled={stepCursor >= maxStep}
                    onClick={() => {
                      setIsPlaying(false);
                      setStepCursor(maxStep);
                    }}
                    title="Jump to end"
                  >
                    <SkipForward size={14} />
                  </button>
                  <span className="step-counter">
                    Step {sim.steps.length === 0 ? 0 : stepCursor + 1} / {sim.steps.length}
                  </span>
                </div>
              )}

              <div className="tabs">
                <button
                  className={`tab-btn ${activeTab === 'timeline' ? 'active' : ''}`}
                  onClick={() => setActiveTab('timeline')}
                >
                  Timeline
                </button>
                <button
                  className={`tab-btn ${activeTab === 'dsl' ? 'active' : ''}`}
                  onClick={() => setActiveTab('dsl')}
                >
                  <Code2 size={12} style={{ verticalAlign: -1, marginRight: 4 }} />
                  Edit DSL
                </button>
              </div>
            </div>
          </div>

          <div className="panel-body">
            {activeTab === 'timeline' ? (
              <>
                <div className="timeline-scroll">
                  <table className="swimlane-table">
                    <thead>
                      <tr>
                        <th style={{ textAlign: 'left', paddingLeft: 12 }}>TXN</th>
                        {sim.steps.map((st, idx) => (
                          <th key={`${st.operation.id}-${idx}`}>#{idx + 1}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {txIds.map((txId, rowIdx) => {
                        const color = TX_COLORS[rowIdx % TX_COLORS.length]!;
                        return (
                          <tr key={txId}>
                            <td className="tx-col" style={{ color }}>
                              {txId}
                              <div
                                style={{
                                  fontSize: 9.5,
                                  color: 'var(--text-dim)',
                                  fontWeight: 500,
                                  textTransform: 'uppercase',
                                }}
                              >
                                {currentStep?.txStates[txId] ?? 'idle'}
                              </div>
                            </td>
                            {sim.steps.map((st, idx) => (
                              <td key={`${txId}-${idx}`} className="swimlane-cell">
                                {st.operation.txId === txId ? (
                                  <button
                                    className={`op-chip ${idx <= stepCursor ? 'executed' : ''} ${idx === stepCursor ? 'current' : ''} status-${st.status}`}
                                    onClick={() => {
                                      setIsPlaying(false);
                                      setStepCursor(idx);
                                    }}
                                  >
                                    <span>{formatOperation(st.operation)}</span>
                                    <span className="op-chip-sub">
                                      {st.readValue !== undefined
                                        ? `→ ${String(st.readValue)}`
                                        : st.detectedAnomalyCode
                                          ? st.detectedAnomalyCode
                                          : st.status}
                                    </span>
                                  </button>
                                ) : null}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {currentStep && (
                  <div className="active-event-bar">
                    <div>
                      <span style={{ color: 'var(--accent)', fontWeight: 700, marginRight: 8 }}>
                        Step #{stepCursor + 1}:
                      </span>
                      <span>{currentStep.message}</span>
                    </div>
                    {currentStep.newEdges.length > 0 && (
                      <span className="tag" style={{ color: 'var(--amber)' }}>
                        +{currentStep.newEdges.length} DSG edge{currentStep.newEdges.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div>
                <p style={{ marginTop: 0, color: 'var(--text-muted)', fontSize: 13 }}>
                  Write any concurrent schedule using the <code className="mono">.txs</code> DSL
                  (<code>BEGIN</code>, <code>R(key)</code>, <code>W(key, val)</code>,{' '}
                  <code>PREAD(prefix)</code>, <code>INSERT(key, val)</code>, <code>COMMIT</code>,{' '}
                  <code>ABORT</code>) and analyze it across all 6 isolation levels instantly.
                </p>
                <textarea
                  className="dsl-textarea"
                  value={dslText}
                  onChange={(e) => setDslText(e.target.value)}
                  spellCheck={false}
                />
                {dslErrors.length > 0 && (
                  <div
                    style={{
                      marginTop: 8,
                      padding: '8px 12px',
                      borderRadius: 6,
                      background: 'var(--rose-soft)',
                      color: 'var(--rose)',
                      fontSize: 12,
                      fontFamily: 'var(--mono)',
                    }}
                  >
                    {dslErrors.map((err, i) => (
                      <div key={i}>{err}</div>
                    ))}
                  </div>
                )}
                <div style={{ marginTop: 12, display: 'flex', gap: 10 }}>
                  <button className="btn btn-primary" onClick={handleApplyDsl}>
                    <Terminal size={14} /> Parse &amp; Analyze Schedule
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      setDslText(formatScheduleToDsl(activeSchedule));
                      setDslErrors([]);
                    }}
                  >
                    Reset to Current
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* DSG + MVCC Version Chains */}
        <section className="analysis-grid">
          <div className="panel">
            <div className="panel-header">
              <div className="panel-title">
                <GitBranch size={14} /> Adya Dependency Serialization Graph (DSG)
              </div>
              <span className="tag">
                {currentStep?.edges.length ?? 0} edge{(currentStep?.edges.length ?? 0) === 1 ? '' : 's'}
                {liveCycles.length > 0 ? ` · ${liveCycles.length} cycle` : ''}
              </span>
            </div>
            <div className="panel-body">
              <DsgGraph
                txIds={txIds}
                txStates={currentStep?.txStates ?? sim.txStates}
                edges={currentStep?.edges ?? sim.edges}
                cycles={liveCycles}
              />
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <div className="panel-title">
                <Database size={14} /> Live MVCC Tuple Version Chains
              </div>
              <span className="tag">
                {Object.keys(currentStep?.versionChains ?? {}).length} key(s)
              </span>
            </div>
            <div className="panel-body">
              <MvccChains
                versionChains={currentStep?.versionChains ?? {}}
                locks={currentStep?.locks ?? []}
                waitsFor={currentStep?.waitsFor ?? []}
              />
            </div>
          </div>
        </section>

        {/* Findings & Remediation */}
        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <ShieldAlert size={14} /> Findings &amp; Remediation Guidance
            </div>
            <span className="tag">{levelMeta.sqlStandard}</span>
          </div>
          <div className="panel-body">
            {sim.anomalies.length === 0 ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  color: 'var(--green)',
                  fontSize: 13.5,
                }}
              >
                <CheckCircle2 size={18} />
                <span>
                  {sim.summary} Final state:{' '}
                  <code className="mono" style={{ color: 'var(--text)' }}>
                    {JSON.stringify(sim.finalState)}
                  </code>
                </span>
              </div>
            ) : (
              sim.anomalies.map((a, idx) => (
                <div key={`${a.code}-${idx}`} className={`finding-card ${a.severity}`}>
                  <div className="finding-head">
                    <span className="tag">{a.code}</span>
                    <span>{a.title}</span>
                  </div>
                  <p style={{ margin: '4px 0', color: 'var(--text-muted)', fontSize: 13 }}>
                    {a.explanation}
                  </p>
                  <p style={{ margin: '4px 0 0', color: 'var(--green)', fontSize: 12.5 }}>
                    <strong>Fix:</strong> {a.fix}
                  </p>
                </div>
              ))
            )}

            {activeSchedule.remediation && (
              <div style={{ marginTop: 14 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                  Recommended Pattern: {activeSchedule.remediation.summary}
                </div>
                <pre className="sql-block">{activeSchedule.remediation.sqlExample}</pre>
              </div>
            )}
          </div>
        </section>
      </main>

      <footer className="footer">
        <strong>txscope</strong> · Licensed under GNU General Public License v3.0 (GPL-3.0) ·
        MVCC, Strict 2PL, SSI &amp; Adya Dependency Serialization Graph Workbench
      </footer>
    </div>
  );
}
export default App;
