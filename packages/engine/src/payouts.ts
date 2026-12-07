import type { GameConfig } from './config.ts';
import type { RoundState } from './types.ts';

export interface PayoutResult {
  ranking: number[]; // player indices, winner first
  amounts: bigint[]; // per player index, in the token's smallest unit
  treasury: bigint;
}

// Splits the pool (smallest units, e.g. STRK wei). Shares that have nobody
// to go to (no hunters, no ghosts, too few players) roll to the winner.
// Rounding dust goes to the treasury so the total always equals the pool.
export function computePayouts(s: RoundState, pool: bigint, cfg: GameConfig): PayoutResult {
  if (!s.ended || s.winner === null) throw new Error('round not ended');
  const n = s.players.length;
  const bps = cfg.payoutBps;
  const total = bps.first + bps.second + bps.third + bps.places4to10 + bps.hunters + bps.ghosts + bps.treasury;
  if (total !== 10000) throw new Error(`payout bps must sum to 10000, got ${total}`);

  const ranking = [s.winner, ...[...s.eliminationOrder].reverse().filter((i) => i !== s.winner)];
  for (const p of s.players) if (!ranking.includes(p.index)) ranking.push(p.index);

  const amounts: bigint[] = new Array(n).fill(0n);
  const share = (b: number) => (pool * BigInt(b)) / 10000n;
  let rollToWinner = 0n;
  let assigned = 0n;
  const give = (idx: number, amt: bigint) => {
    amounts[idx] += amt;
    assigned += amt;
  };

  const places = [bps.first, bps.second, bps.third];
  places.forEach((b, rank) => {
    if (ranking[rank] !== undefined) give(ranking[rank], share(b));
    else rollToWinner += share(b);
  });

  const mid = ranking.slice(3, 10);
  const midPool = share(bps.places4to10);
  if (mid.length > 0) {
    const each = midPool / BigInt(mid.length);
    for (const idx of mid) give(idx, each);
  } else rollToWinner += midPool;

  const proRata = (b: number, points: (i: number) => number) => {
    const sub = share(b);
    const totalPts = s.players.reduce((acc, p) => acc + points(p.index), 0);
    if (totalPts === 0) {
      rollToWinner += sub;
      return;
    }
    for (const p of s.players) {
      const pts = points(p.index);
      if (pts > 0) give(p.index, (sub * BigInt(pts)) / BigInt(totalPts));
    }
  };
  proRata(bps.hunters, (i) => s.players[i].hunterPoints);
  proRata(bps.ghosts, (i) => s.players[i].ghostPoints);

  give(ranking[0], rollToWinner);
  const treasury = pool - assigned;
  return { ranking, amounts, treasury };
}
