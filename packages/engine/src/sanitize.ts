import type { Action, CreditKind, ItemKind } from './types.ts';

export const ITEM_KINDS: readonly ItemKind[] = ['charm', 'mirror', 'antidote'];
export const CREDIT_KINDS: readonly CreditKind[] = ['pass', 'lantern', 'charm', 'mirror', 'antidote'];
const TARGETED = new Set(['pass', 'lantern', 'accuse', 'haunt', 'predict']);

const isIndex = (x: unknown, n: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < n;

// Rebuilds an action from untrusted input with only the known fields, or
// returns null. The engine runs every action through this, so a malformed
// action is dropped the same way by the server, the verifier and the
// simulator, and can never put NaN or junk into the secret state.
export function sanitizeAction(raw: unknown, playerCount: number): Action | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const t = a.t;
  if (typeof t !== 'string' || !isIndex(a.p, playerCount)) return null;
  const p = a.p;
  if (TARGETED.has(t)) {
    if (!isIndex(a.target, playerCount)) return null;
    return { t, p, target: a.target } as Action;
  }
  if (t === 'useItem') {
    if (typeof a.item !== 'string' || !ITEM_KINDS.includes(a.item as ItemKind)) return null;
    return { t, p, item: a.item as ItemKind };
  }
  if (t === 'setAbsence') {
    if (a.n === null) return { t, p, n: null };
    if (typeof a.n !== 'number' || !Number.isInteger(a.n) || a.n < 1 || a.n > 50) return null;
    return { t, p, n: a.n };
  }
  if (t === 'credit') {
    if (typeof a.kind !== 'string' || !CREDIT_KINDS.includes(a.kind as CreditKind)) return null;
    if (typeof a.qty !== 'number' || !Number.isInteger(a.qty) || a.qty < 1 || a.qty > 1000) return null;
    if (typeof a.ref !== 'string' || a.ref.length > 200) return null;
    return { t, p, kind: a.kind as CreditKind, qty: a.qty, ref: a.ref };
  }
  return null;
}
