import { ArrowRight, Lock } from 'lucide-react';
import type { LockEntry, TupleVersion } from '../engine/types.js';

interface MvccChainsProps {
  versionChains: Record<string, TupleVersion[]>;
  locks: LockEntry[];
  waitsFor: Array<{ waiter: string; holder: string; key: string }>;
}

export function MvccChains({ versionChains, locks, waitsFor }: MvccChainsProps) {
  const entries = Object.entries(versionChains);

  return (
    <div className="chains-list">
      {entries.map(([key, chain]) => (
        <div key={key} className="chain-row">
          <div className="chain-key">
            <span>{key}</span>
            <span style={{ fontSize: 11, color: 'var(--text-dim)', fontWeight: 500 }}>
              {chain.length} version{chain.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="version-track">
            {chain.map((v, idx) => {
              const cls = v.abortedByXmin
                ? 'aborted'
                : v.committedByXmin
                  ? 'committed'
                  : 'uncommitted';
              return (
                <div key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {idx > 0 && <ArrowRight size={13} color="#657390" />}
                  <div className={`version-box ${cls}`}>
                    <div className="version-val">
                      {v.id}: {String(v.value)}
                    </div>
                    <div className="version-meta">
                      xmin={v.xmin}
                      {v.xmax ? ` xmax=${v.xmax}` : ''}
                    </div>
                    <div className="version-meta" style={{ color: v.abortedByXmin ? 'var(--rose)' : v.committedByXmin ? 'var(--green)' : 'var(--amber)' }}>
                      {v.abortedByXmin ? 'aborted' : v.committedByXmin ? 'committed' : 'uncommitted'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {(locks.length > 0 || waitsFor.length > 0) && (
        <div className="chain-row">
          <div className="chain-key" style={{ color: 'var(--purple)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Lock size={13} /> Active Locks &amp; Wait-For Graph
            </span>
          </div>
          {locks.length > 0 && (
            <div className="locks-grid">
              {locks.map((l, idx) => (
                <span key={`${l.txId}-${l.key}-${l.mode}-${idx}`} className="lock-pill">
                  <strong style={{ color: l.mode === 'X' ? 'var(--rose)' : l.mode === 'SIREAD' ? 'var(--cyan)' : 'var(--green)' }}>
                    {l.mode}
                  </strong>{' '}
                  {l.txId} → {l.isPredicate ? `${l.key}*` : l.key}
                </span>
              ))}
            </div>
          )}
          {waitsFor.length > 0 && (
            <div style={{ marginTop: 4, fontSize: 11.5, fontFamily: 'var(--mono)', color: 'var(--rose)' }}>
              Wait-For: {waitsFor.map((w) => `${w.waiter} waits on ${w.holder} (${w.key})`).join(' · ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
