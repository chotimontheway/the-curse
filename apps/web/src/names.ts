// Deterministic village names so 200 hex addresses stay readable.
const ADJ = [
  'Pale', 'Ashen', 'Hollow', 'Grim', 'Quiet', 'Crooked', 'Weeping', 'Silver', 'Black', 'Lantern', 'Bitter', 'Gloam',
  'Rusted', 'Sallow', 'Wicked', 'Faded', 'Briar', 'Cinder', 'Dusk', 'Frost', 'Gaunt', 'Hush', 'Ivory', 'Moth',
  'Murk', 'Night', 'Raven', 'Salt', 'Thorn', 'Velvet', 'Wane', 'Wither',
];
const NOUN = [
  'Heron', 'Wren', 'Widow', 'Miller', 'Tanner', 'Shepherd', 'Bellringer', 'Gravedigger', 'Weaver', 'Friar', 'Smith',
  'Hound', 'Owl', 'Moth', 'Fox', 'Crow', 'Sexton', 'Chandler', 'Ferryman', 'Cobbler', 'Herbalist', 'Baker', 'Mason',
  'Piper', 'Reeve', 'Scribe', 'Thatcher', 'Tinker', 'Warden', 'Hermit', 'Midwife', 'Saint',
];

// House players the server adds to a short lobby in the public demo.
let house = new Set<string>();
export function setHouse(addrs: string[]): void {
  house = new Set(addrs.map((a) => BigInt(a).toString()));
}
export function isHouse(addr: string): boolean {
  try {
    return house.has(BigInt(addr).toString());
  } catch {
    return false;
  }
}

export function villageName(addr: string, index: number): string {
  let h = 2166136261;
  for (const ch of addr.toLowerCase()) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `${ADJ[h % ADJ.length]} ${NOUN[(h >>> 8) % NOUN.length]} ${index + 1}${isHouse(addr) ? ' (bot)' : ''}`;
}

export function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a;
}

// Rough chance that a player holds a curse, from the public list alone.
// A holder appears on every list; a non-holder appears with probability q.
export function curseOdds(streak: number, listSize: number, curses: number, survivors: number): number {
  if (survivors <= 1 || curses <= 0) return 0;
  if (streak <= 0) return 0;
  const prior = curses / survivors;
  const q = Math.max(0.0001, Math.min(1, (listSize - curses) / Math.max(1, survivors - curses)));
  const qk = q ** streak;
  // Never claim certainty: the list cannot prove anything about one name.
  return Math.min(0.99, prior / (prior + (1 - prior) * qk));
}
