import type { CSSProperties, ReactNode } from 'react';

// Deterministic occult seal for each villager, drawn from their address.
// Same address, same seal, on every screen.

const HUES = [352, 18, 38, 152, 188, 212, 262, 292];

function bytesOf(addr: string): number[] {
  // FNV-1a stream over the address, enough entropy for a drawing.
  let h = 0x811c9dc5;
  const out: number[] = [];
  const s = addr.toLowerCase();
  for (let round = 0; out.length < 24; round++) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i) + round * 131;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out.push(h & 255, (h >>> 8) & 255, (h >>> 16) & 255, (h >>> 24) & 255);
  }
  return out;
}

export function sigilHue(addr: string): number {
  return HUES[bytesOf(addr)[0] % HUES.length];
}

export function Sigil({ addr, size = 36, className = '', title }: { addr: string; size?: number; className?: string; title?: string }) {
  const b = bytesOf(addr);
  const hue = HUES[b[0] % HUES.length];
  const spokes = 5 + (b[1] % 4); // 5..8 points on the ring
  const pts = Array.from({ length: spokes }, (_, i) => {
    const a = (i / spokes) * Math.PI * 2 - Math.PI / 2 + (b[2] / 255) * 0.6;
    return [20 + Math.cos(a) * 12, 20 + Math.sin(a) * 12] as const;
  });
  // A star path that skips k points, plus one chord and a mark in the middle.
  const k = 2 + (b[3] % Math.max(1, Math.floor((spokes - 1) / 2)));
  const order: number[] = [];
  for (let i = 0, j = 0; i < spokes; i++, j = (j + k) % spokes) order.push(j);
  const star = order.map((j, i) => `${i ? 'L' : 'M'}${pts[j][0].toFixed(2)} ${pts[j][1].toFixed(2)}`).join(' ') + ' Z';
  const c1 = pts[b[4] % spokes];
  const c2 = pts[(b[4] + 1 + (b[5] % (spokes - 1))) % spokes];
  const mark = b[6] % 4;
  const gid = `sg-${addr.replace(/[^0-9a-zA-Z]/g, '').slice(-14)}`;
  const style = { '--h': hue } as CSSProperties;
  return (
    <svg className={`sigil-seal ${className}`} style={style} width={size} height={size} viewBox="0 0 40 40" role="img" aria-label={title ?? 'villager seal'}>
      <defs>
        <radialGradient id={gid} cx="50%" cy="40%" r="65%">
          <stop offset="0%" stopColor={`hsl(${hue} 45% 22%)`} />
          <stop offset="100%" stopColor={`hsl(${hue} 40% 8%)`} />
        </radialGradient>
      </defs>
      <circle cx="20" cy="20" r="19" fill={`url(#${gid})`} />
      <circle cx="20" cy="20" r="17.2" fill="none" stroke={`hsl(${hue} 60% 62% / .55)`} strokeWidth=".7" strokeDasharray={b[9] % 2 ? '1.6 1.2' : 'none'} />
      <path d={star} fill="none" stroke={`hsl(${hue} 75% 72%)`} strokeWidth="1.25" strokeLinejoin="round" />
      <line x1={c1[0]} y1={c1[1]} x2={c2[0]} y2={c2[1]} stroke={`hsl(${hue} 70% 80% / .7)`} strokeWidth=".8" />
      {mark === 0 && <circle cx="20" cy="20" r="2.2" fill={`hsl(${hue} 85% 78%)`} />}
      {mark === 1 && <path d="M17.6 17.4a3.2 3.2 0 1 0 4.8 4.2a2.6 2.6 0 1 1 -4.8 -4.2z" fill={`hsl(${hue} 85% 78%)`} />}
      {mark === 2 && <rect x="18.3" y="18.3" width="3.4" height="3.4" transform="rotate(45 20 20)" fill={`hsl(${hue} 85% 78%)`} />}
      {mark === 3 && <circle cx="20" cy="20" r="2.6" fill="none" stroke={`hsl(${hue} 85% 78%)`} strokeWidth="1" />}
    </svg>
  );
}

// ---------- small icon set (stroke icons, currentColor) ----------

const ICONS: Record<string, ReactNode> = {
  flame: <path d="M12 3c1 3.2 4.6 5 4.6 9.3A4.6 4.6 0 0 1 12 17a4.6 4.6 0 0 1 -4.6 -4.7c0 -2 1 -3.3 2.1 -4.3c0 1.6 .7 2.6 1.6 3c-.3 -2.9 .1 -5.4 .9 -8z M9.5 20.5h5" />,
  eye: <><path d="M2.5 12s3.5 -6.5 9.5 -6.5s9.5 6.5 9.5 6.5s-3.5 6.5 -9.5 6.5s-9.5 -6.5 -9.5 -6.5z" /><circle cx="12" cy="12" r="2.8" /></>,
  coin: <><ellipse cx="12" cy="7" rx="7" ry="3" /><path d="M5 7v5c0 1.7 3.1 3 7 3s7 -1.3 7 -3V7M5 12v5c0 1.7 3.1 3 7 3s7 -1.3 7 -3v-5" /></>,
  people: <><circle cx="9" cy="8" r="3" /><path d="M3.5 19c.6 -3.2 2.8 -5 5.5 -5s4.9 1.8 5.5 5" /><circle cx="17" cy="9" r="2.4" /><path d="M15.8 14.2c2.4 -.2 4.2 1.4 4.7 4.3" /></>,
  scroll: <><path d="M7 4h11a2 2 0 0 1 2 2v1h-4M7 4a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h9a2 2 0 0 0 2 -2V7" /><path d="M8.5 9h6M8.5 12.5h6M8.5 16h4" /></>,
  cards: <><rect x="3.5" y="6" width="9.5" height="14" rx="1.6" transform="rotate(-10 8 13)" /><rect x="10" y="4" width="9.5" height="14" rx="1.6" transform="rotate(8 15 11)" /></>,
  crown: <path d="M4 18h16M5 15l-1.5 -8l5 3.6L12 5l3.5 5.6l5 -3.6L19 15z" />,
  lantern: <><path d="M9 4h6M12 2v2M8 7h8l-1 11H9z" /><path d="M10.5 11.5c0 -1 1.5 -1.4 1.5 -2.6c.9 .8 1.6 1.7 1.6 2.8a1.55 1.55 0 0 1 -3.1 -.2z" /><path d="M8.5 20h7" /></>,
  skull: <><path d="M12 3a7 7 0 0 0 -7 7c0 2.6 1.3 4.2 2.5 5v3h9v-3c1.2 -.8 2.5 -2.4 2.5 -5a7 7 0 0 0 -7 -7z" /><circle cx="9.3" cy="10.5" r="1.5" /><circle cx="14.7" cy="10.5" r="1.5" /><path d="M10.5 18v2.5M13.5 18v2.5" /></>,
  shield: <path d="M12 3l7 3v5c0 4.5 -3 8 -7 10c-4 -2 -7 -5.5 -7 -10V6z" />,
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />,
  ghost: <><path d="M6 20V11a6 6 0 0 1 12 0v9l-2 -1.5l-2 1.5l-2 -1.5l-2 1.5l-2 -1.5z" /><circle cx="10" cy="11" r="1" /><circle cx="14" cy="11" r="1" /></>,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  hourglass: <path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4 -8 9M16 3c0 5 -8 5 -8 9s8 4 8 9" />,
};

export function Icon({ name, size = 18, className = '' }: { name: keyof typeof ICONS | string; size?: number; className?: string }) {
  return (
    <svg className={`icon ${className}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {ICONS[name]}
    </svg>
  );
}

// Circular countdown used in the round header.
export function Ring({ pct, size = 92, children, tone = 'gold' }: { pct: number; size?: number; children?: ReactNode; tone?: 'gold' | 'red' }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  return (
    <div className={`ring ring-${tone}`} style={{ width: size, height: size }}>
      <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden>
        <circle cx="50" cy="50" r={r} className="ring-track" />
        <circle cx="50" cy="50" r={r} className="ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(1, pct)))} />
        {Array.from({ length: 12 }, (_, i) => (
          <line key={i} x1="50" y1="3" x2="50" y2={i % 3 ? '6' : '8'} className="ring-tick" transform={`rotate(${i * 30} 50 50)`} />
        ))}
      </svg>
      <div className="ring-inner">{children}</div>
    </div>
  );
}

// The project mark: a cursed flame with an eye, inside a burning fuse ring.
export function Logo({ size = 34, animated = true, className = '' }: { size?: number; animated?: boolean; className?: string }) {
  return (
    <svg className={`logo ${animated ? 'logo-live' : ''} ${className}`} width={size} height={size} viewBox="0 0 64 64" role="img" aria-label="The Curse">
      <defs>
        <linearGradient id="lg-flame" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffb089" />
          <stop offset=".45" stopColor="#ef4a4f" />
          <stop offset="1" stopColor="#7d121c" />
        </linearGradient>
        <radialGradient id="lg-spark" cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor="#fff6d0" />
          <stop offset=".45" stopColor="#ffc35a" />
          <stop offset="1" stopColor="#ff7a3c" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="32" r="25" fill="none" stroke="#f0b44c" strokeOpacity=".22" strokeWidth="2" />
      <g className="logo-fuse">
        <circle cx="32" cy="32" r="25" fill="none" stroke="#f0b44c" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="110 200" transform="rotate(-40 32 32)" />
        <circle cx="51.15" cy="15.93" r="5.5" fill="url(#lg-spark)" className="logo-spark" />
        <circle cx="51.15" cy="15.93" r="1.6" fill="#fffbe6" />
      </g>
      <g className="logo-flame">
        <path d="M32 9.5c2.6 6.6 12.6 11.4 12.6 23.4A12.6 12.6 0 0 1 19.4 32.9c0-5.9 3-9.8 6-12.6c-.1 4.1 1.6 6.4 3.6 7.4C28 21.3 29.3 14.6 32 9.5z" fill="url(#lg-flame)" />
        <path d="M22.6 35.2Q32 26.6 41.4 35.2Q32 43.8 22.6 35.2z" fill="#0b0609" />
        <ellipse cx="32" cy="35.2" rx="2.1" ry="4.4" fill="#f0b44c" className="logo-pupil" />
      </g>
    </svg>
  );
}
