import type { ReactNode } from 'react';

/**
 * Small, quiet illustrations for empty states and sign-in. They are drawn with the theme's own colours, so they follow
 * light and dark mode, and they share one motif (the hexagon of the logo) so the product feels like one thing.
 */
const hex = (cx: number, cy: number, r: number) =>
  Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i - Math.PI / 6;
    return `${i ? 'L' : 'M'}${(cx + r * Math.cos(a)).toFixed(1)} ${(cy + r * Math.sin(a)).toFixed(1)}`;
  }).join(' ') + ' Z';

function Frame({ children, label, className }: { children: ReactNode; label?: string; className?: string }) {
  return (
    <svg viewBox="0 0 160 120" className={className ?? 'mx-auto h-[112px] w-auto'} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <ellipse cx="80" cy="104" rx="46" ry="5" fill="var(--line)" opacity=".7" />
      {children}
    </svg>
  );
}
const stroke = { stroke: 'var(--line-strong)', strokeWidth: 1.5 } as const;

export const ArtInbox = () => (
  <Frame>
    <g className="art-float">
      <path d="M36 34a8 8 0 0 1 8-8h50a8 8 0 0 1 8 8v22a8 8 0 0 1-8 8H62l-12 10V64h-6a8 8 0 0 1-8-8z" fill="var(--panel)" {...stroke} />
      <path d="M48 38h40M48 48h26" stroke="var(--line-strong)" strokeWidth="3" />
      <path d="M118 50a8 8 0 0 0-8-8H96v18a8 8 0 0 0 8 8h4v9l11-9h3a8 8 0 0 0 8-8z" transform="translate(-4 14)" fill="var(--brand-tint)" stroke="var(--brand)" strokeWidth="1.5" />
      <circle cx="110" cy="70" r="2.2" fill="var(--brand)" />
      <circle cx="119" cy="70" r="2.2" fill="var(--brand)" />
      <circle cx="128" cy="70" r="2.2" fill="var(--brand)" />
    </g>
    <path d={hex(132, 28, 9)} fill="var(--signal)" opacity=".9" />
  </Frame>
);

export const ArtTeam = () => (
  <Frame>
    <g className="art-float">
      <path d={hex(80, 50, 24)} fill="var(--brand)" />
      <circle cx="80" cy="45" r="7" fill="var(--brand-tint)" />
      <path d="M66 62a14 9 0 0 1 28 0" fill="var(--brand-tint)" />
    </g>
    <g className="art-float" style={{ animationDelay: '-2s' }}>
      <path d={hex(40, 66, 15)} fill="var(--panel)" {...stroke} />
      <circle cx="40" cy="63" r="4.5" fill="var(--line-strong)" />
      <path d="M31 74a9 6 0 0 1 18 0" fill="var(--line-strong)" />
    </g>
    <g className="art-float" style={{ animationDelay: '-4s' }}>
      <path d={hex(121, 68, 15)} fill="var(--panel)" {...stroke} />
      <circle cx="121" cy="65" r="4.5" fill="var(--signal)" />
      <path d="M112 76a9 6 0 0 1 18 0" fill="var(--signal)" />
    </g>
  </Frame>
);

export const ArtDoc = () => (
  <Frame>
    <g className="art-float">
      <rect x="50" y="22" width="52" height="68" rx="7" fill="var(--panel-2)" {...stroke} transform="rotate(-6 76 56)" />
      <rect x="58" y="18" width="52" height="68" rx="7" fill="var(--panel)" {...stroke} />
      <path d="M68 34h30M68 44h30M68 54h18" stroke="var(--line-strong)" strokeWidth="3" />
      <path d="M68 68h12" stroke="var(--brand)" strokeWidth="3" />
    </g>
    <path d="M118 30l2.4 6.1L127 38.5l-6.6 2.4L118 47l-2.4-6.1L109 38.5l6.6-2.4z" fill="var(--signal)" />
  </Frame>
);

export const ArtShield = () => (
  <Frame>
    <g className="art-float">
      <path d="M80 18l30 11v24c0 20-13 33-30 40-17-7-30-20-30-40V29z" fill="var(--brand-tint)" stroke="var(--brand)" strokeWidth="1.6" />
      <path d="M66 55l10 10 19-21" stroke="var(--brand)" strokeWidth="4" />
    </g>
  </Frame>
);

export const ArtCall = () => (
  <Frame>
    <g className="art-float">
      <rect x="58" y="20" width="44" height="76" rx="9" fill="var(--panel)" {...stroke} />
      <path d="M72 28h16" stroke="var(--line-strong)" strokeWidth="2.5" />
      <circle cx="80" cy="60" r="12" fill="var(--brand)" />
      <path d="M75.5 56.5c.4 4 3.6 7.2 7.6 7.6l2-2.4-3-1.8-1.4 1c-1.2-.5-2.4-1.7-2.9-2.9l1-1.4-1.8-3z" fill="var(--brand-tint)" />
    </g>
    <path className="art-wave" d="M110 48c4 6 4 14 0 20" stroke="var(--brand)" strokeWidth="2.2" />
    <path className="art-wave w2" d="M118 42c7 10 7 26 0 36" stroke="var(--brand)" strokeWidth="2.2" />
    <path className="art-wave" d="M50 48c-4 6-4 14 0 20" stroke="var(--signal)" strokeWidth="2.2" />
    <path className="art-wave w2" d="M42 42c-7 10-7 26 0 36" stroke="var(--signal)" strokeWidth="2.2" />
  </Frame>
);

export const ArtFlow = () => (
  <Frame>
    <path d="M44 38h30a10 10 0 0 1 10 10v8a10 10 0 0 0 10 10h22" stroke="var(--line-strong)" strokeWidth="2" strokeDasharray="4 5" className="art-dash" />
    <g className="art-float">
      <rect x="26" y="26" width="36" height="24" rx="7" fill="var(--signal)" />
      <path d="M38 38l5 4 8-9" stroke="#2b1c00" strokeWidth="2.4" />
    </g>
    <g className="art-float" style={{ animationDelay: '-3s' }}>
      <rect x="98" y="54" width="36" height="24" rx="7" fill="var(--brand)" />
      <circle cx="116" cy="66" r="5" fill="var(--brand-tint)" />
    </g>
    <rect x="62" y="80" width="36" height="14" rx="7" fill="var(--panel)" {...stroke} />
  </Frame>
);

export const ArtPulse = () => (
  <Frame>
    <g className="art-float">
      <rect x="34" y="28" width="92" height="58" rx="9" fill="var(--panel)" {...stroke} />
      <path d="M44 62h14l7-18 11 32 8-22 6 8h26" stroke="var(--brand)" strokeWidth="2.6" className="art-draw" />
    </g>
    <circle cx="126" cy="28" r="5" fill="var(--signal)" />
  </Frame>
);

export const ArtApps = () => (
  <Frame>
    <g className="art-float">
      {[
        [56, 40, 'var(--brand)'],
        [92, 40, 'var(--signal)'],
        [56, 74, 'var(--panel)'],
        [92, 74, 'var(--brand-tint)'],
      ].map(([x, y, f], i) => (
        <rect key={i} x={x as number} y={(y as number) - 14} width="26" height="26" rx="8" fill={f as string} {...(f === 'var(--panel)' ? stroke : {})} />
      ))}
    </g>
  </Frame>
);

export const ArtSpark = () => (
  <Frame>
    <g className="art-float">
      <path d="M80 20l7 19 19 7-19 7-7 19-7-19-19-7 19-7z" fill="var(--brand)" />
      <path d="M116 66l3.5 9 9 3.5-9 3.5-3.5 9-3.5-9-9-3.5 9-3.5z" fill="var(--signal)" />
      <path d="M44 62l2.5 6.5 6.5 2.5-6.5 2.5L44 80l-2.5-6.5L35 71l6.5-2.5z" fill="var(--brand-tint)" stroke="var(--brand)" strokeWidth="1.2" />
    </g>
  </Frame>
);

/** The large illustration beside the sign-in form: a hive of AI employees working across your channels. */
export function HiveHero({ className }: { className?: string }) {
  const cells: { x: number; y: number; r: number; fill: string; op: number; delay: number }[] = [
    { x: 200, y: 200, r: 64, fill: '#0b6e6e', op: 1, delay: 0 },
    { x: 312, y: 135, r: 44, fill: '#1c2430', op: 1, delay: -1.4 },
    { x: 312, y: 265, r: 44, fill: '#1c2430', op: 1, delay: -2.8 },
    { x: 88, y: 135, r: 44, fill: '#1c2430', op: 1, delay: -4.2 },
    { x: 88, y: 265, r: 44, fill: '#1c2430', op: 1, delay: -5.6 },
    { x: 200, y: 70, r: 36, fill: '#F2A516', op: 0.95, delay: -3.2 },
    { x: 200, y: 330, r: 36, fill: '#1c2430', op: 1, delay: -1 },
  ];
  return (
    <svg viewBox="0 0 400 400" className={className} aria-hidden fill="none" strokeLinecap="round" strokeLinejoin="round">
      <defs>
        <radialGradient id="hive-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#3fb8ae" stopOpacity=".35" />
          <stop offset="100%" stopColor="#3fb8ae" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="200" cy="200" r="190" fill="url(#hive-glow)" />
      {[
        [200, 200, 312, 135],
        [200, 200, 312, 265],
        [200, 200, 88, 135],
        [200, 200, 88, 265],
        [200, 200, 200, 70],
        [200, 200, 200, 330],
      ].map(([x1, y1, x2, y2], i) => (
        <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#3fb8ae" strokeOpacity=".35" strokeWidth="1.5" strokeDasharray="3 7" className="art-dash" />
      ))}
      {cells.map((c, i) => (
        <g key={i} className="art-float" style={{ animationDelay: `${c.delay}s`, transformOrigin: `${c.x}px ${c.y}px` }}>
          <path d={hex(c.x, c.y, c.r)} fill={c.fill} fillOpacity={c.op} stroke="#3fb8ae" strokeOpacity={i === 0 ? 0 : 0.4} strokeWidth="1.5" />
        </g>
      ))}
      {/* centre: a staff badge */}
      <circle cx="200" cy="190" r="15" fill="#ddf0ee" />
      <path d="M170 232a30 20 0 0 1 60 0" fill="#ddf0ee" />
      {/* the channels around it */}
      <g stroke="#c9d1d8" strokeWidth="3">
        <path d="M296 126h32a4 4 0 0 1 4 4v14a4 4 0 0 1-4 4h-18l-9 8v-8h-5a4 4 0 0 1-4-4v-14a4 4 0 0 1 4-4z" />
        <path d="M296 258c0 11 9 20 20 20l5-5-8-5-3 3c-3-1-6-4-7-7l3-3-5-8z" />
        <path d="M72 124h32v22H72zM72 124l16 12 16-12" />
        <path d="M76 248h24M76 260h24M76 272h14" />
        <path d="M188 70l6 6 12-14" strokeWidth="3.5" stroke="#2b1c00" />
      </g>
      <circle cx="200" cy="330" r="5" fill="#3fb8ae" className="art-ping" />
      <circle cx="318" cy="60" r="4" fill="#F2A516" className="art-ping" style={{ animationDelay: '-1s' }} />
      <circle cx="70" cy="340" r="3" fill="#3fb8ae" className="art-ping" style={{ animationDelay: '-2s' }} />
    </svg>
  );
}
