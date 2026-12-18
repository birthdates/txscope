import { useMemo, useState } from 'react';
import type { DependencyEdge, TxStatus } from '../engine/types.js';

interface DsgGraphProps {
  txIds: string[];
  txStates: Record<string, TxStatus>;
  edges: DependencyEdge[];
  cycles: string[][];
}

const EDGE_COLORS: Record<DependencyEdge['type'], string> = {
  wr: '#34d399',
  ww: '#fbbf24',
  rw: '#fb7185',
};

const EDGE_LABELS: Record<DependencyEdge['type'], string> = {
  wr: 'wr (read-from)',
  ww: 'ww (overwrite)',
  rw: 'rw (anti-dep)',
};

export function DsgGraph({ txIds, txStates, edges, cycles }: DsgGraphProps) {
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  const cycleEdgeIds = useMemo(() => {
    const set = new Set<string>();
    for (const cy of cycles) {
      const nodes = new Set(cy);
      for (const e of edges) {
        if (nodes.has(e.from) && nodes.has(e.to)) {
          set.add(e.id);
        }
      }
    }
    return set;
  }, [cycles, edges]);

  const width = 560;
  const height = 290;
  const cx = width / 2;
  const cy = height / 2;
  const rx = txIds.length === 2 ? 155 : 160;
  const ry = txIds.length === 2 ? 0 : 88;

  const positions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    txIds.forEach((id, i) => {
      if (txIds.length === 1) {
        map.set(id, { x: cx, y: cy });
      } else if (txIds.length === 2) {
        map.set(id, { x: cx + (i === 0 ? -rx : rx), y: cy });
      } else {
        const angle = (i / txIds.length) * Math.PI * 2 - Math.PI / 2;
        map.set(id, { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry });
      }
    });
    return map;
  }, [txIds, cx, cy, rx, ry]);

  // Group parallel edges between same unordered pair to curve cleanly
  const edgePairCounts = useMemo(() => {
    const counts = new Map<string, number>();
    const indexMap = new Map<string, number>();
    for (const e of edges) {
      const pair = [e.from, e.to].sort().join('--');
      const idx = counts.get(pair) ?? 0;
      counts.set(pair, idx + 1);
      indexMap.set(e.id, idx);
    }
    return { counts, indexMap };
  }, [edges]);

  const hoveredEdge = edges.find((e) => e.id === hoveredEdgeId) ?? null;

  return (
    <div className="dsg-container">
      <svg
        className="dsg-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Dependency Serialization Graph"
      >
        <defs>
          {(['wr', 'ww', 'rw'] as const).map((type) => (
            <marker
              key={type}
              id={`arrow-${type}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill={EDGE_COLORS[type]} />
            </marker>
          ))}
        </defs>

        {edges.length === 0 && (
          <text
            x={cx}
            y={cy}
            textAnchor="middle"
            fill="#657390"
            fontSize="13"
            fontFamily="var(--mono)"
          >
            No dependency edges recorded yet at this step.
          </text>
        )}

        {edges.map((e) => {
          const p1 = positions.get(e.from);
          const p2 = positions.get(e.to);
          if (!p1 || !p2) return null;

          const pairKey = [e.from, e.to].sort().join('--');
          const total = edgePairCounts.counts.get(pairKey) ?? 1;
          const idx = edgePairCounts.indexMap.get(e.id) ?? 0;

          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const dist = Math.hypot(dx, dy) || 1;
          const nx = -dy / dist;
          const ny = dx / dist;

          const nodeRadius = 30;
          const spread = total === 1 ? 0 : (idx - (total - 1) / 2) * 58;
          const directionFlip = e.from > e.to ? -1 : 1;
          const curveOffset = spread === 0 ? 0 : spread * directionFlip;

          const midX = (p1.x + p2.x) / 2 + nx * curveOffset;
          const midY = (p1.y + p2.y) / 2 + ny * curveOffset;

          const sdx = midX - p1.x;
          const sdy = midY - p1.y;
          const sDist = Math.hypot(sdx, sdy) || 1;
          const startX = p1.x + (sdx / sDist) * nodeRadius;
          const startY = p1.y + (sdy / sDist) * nodeRadius;

          const edx = p2.x - midX;
          const edy = p2.y - midY;
          const eDist = Math.hypot(edx, edy) || 1;
          const endX = p2.x - (edx / eDist) * (nodeRadius + 4);
          const endY = p2.y - (edy / eDist) * (nodeRadius + 4);

          const labelX = 0.25 * startX + 0.5 * midX + 0.25 * endX;
          const labelY = 0.25 * startY + 0.5 * midY + 0.25 * endY;

          const inCycle = cycleEdgeIds.has(e.id);
          const isHovered = hoveredEdgeId === e.id;
          const color = EDGE_COLORS[e.type];

          return (
            <g
              key={e.id}
              onMouseEnter={() => setHoveredEdgeId(e.id)}
              onMouseLeave={() => setHoveredEdgeId(null)}
              style={{ cursor: 'pointer' }}
            >
              <path
                d={`M ${startX} ${startY} Q ${midX} ${midY} ${endX} ${endY}`}
                fill="none"
                stroke={color}
                strokeWidth={inCycle || isHovered ? 3.2 : 2}
                strokeDasharray={e.type === 'rw' ? '6 4' : undefined}
                opacity={hoveredEdgeId && !isHovered ? 0.35 : 0.95}
                markerEnd={`url(#arrow-${e.type})`}
              />
              <rect
                x={labelX - 38}
                y={labelY - 11}
                width={76}
                height={20}
                rx={10}
                fill="#0b0e14"
                stroke={color}
                strokeWidth={inCycle ? 1.5 : 1}
              />
              <text
                x={labelX}
                y={labelY + 3}
                textAnchor="middle"
                fill={color}
                fontSize="10"
                fontWeight="600"
                fontFamily="var(--mono)"
              >
                {e.type}({e.key.length > 7 ? `${e.key.slice(0, 6)}…` : e.key})
              </text>
            </g>
          );
        })}

        {txIds.map((txId) => {
          const pos = positions.get(txId);
          if (!pos) return null;
          const st = txStates[txId] ?? 'not_started';
          const border =
            st === 'committed'
              ? '#34d399'
              : st === 'aborted'
                ? '#fb7185'
                : st === 'blocked'
                  ? '#c084fc'
                  : '#60a5fa';
          return (
            <g key={txId}>
              <circle
                cx={pos.x}
                cy={pos.y}
                r={28}
                fill="#141a28"
                stroke={border}
                strokeWidth={2.5}
              />
              <text
                x={pos.x}
                y={pos.y + 1}
                textAnchor="middle"
                fill="#e6ecf8"
                fontSize="14"
                fontWeight="700"
                fontFamily="var(--mono)"
              >
                {txId}
              </text>
              <text
                x={pos.x}
                y={pos.y + 15}
                textAnchor="middle"
                fill={border}
                fontSize="8.5"
                fontWeight="600"
                fontFamily="var(--mono)"
              >
                {st.toUpperCase()}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="dsg-legend">
        {(['wr', 'ww', 'rw'] as const).map((t) => (
          <span key={t} className="legend-item">
            <span className="legend-line" style={{ background: EDGE_COLORS[t] }} />
            {EDGE_LABELS[t]}
          </span>
        ))}
        {cycles.length > 0 && (
          <span className="tag" style={{ color: 'var(--rose)', borderColor: 'rgba(251,113,133,0.4)' }}>
            CYCLE: {cycles.map((c) => [...c, c[0]].join(' → ')).join(' | ')}
          </span>
        )}
      </div>

      {hoveredEdge && (
        <div
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            background: 'var(--bg)',
            border: '1px solid var(--border-strong)',
            fontSize: 12,
            color: 'var(--text-muted)',
          }}
        >
          <strong style={{ color: EDGE_COLORS[hoveredEdge.type] }}>
            {hoveredEdge.from} --{hoveredEdge.type}({hoveredEdge.key})--&gt; {hoveredEdge.to}:
          </strong>{' '}
          {hoveredEdge.description}
        </div>
      )}

      {edges.length > 0 && (
        <div className="edge-list">
          {edges.map((e) => (
            <div key={e.id} className="edge-row">
              <span style={{ color: EDGE_COLORS[e.type], fontWeight: 700, minWidth: 30 }}>{e.type}</span>
              <span>
                {e.from} → {e.to}
              </span>
              <span style={{ color: 'var(--text-dim)' }}>[{e.key}]</span>
              <span style={{ color: 'var(--text-muted)', fontFamily: 'var(--sans)', fontSize: 11.5 }}>
                {e.description}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
