// Collects what belongs to the treasury: each finished round's share once its
// challenge window is over (claim_treasury), and the Antidote forfeits
// (claim_forfeits). Anyone may send both calls and the STRK always goes to the
// treasury address in the contract config, so Fate sending them is safe.
//
// The round list comes from the runners, which re-read every finished round
// from the chain about once a minute: no extra reads are needed to find the
// rounds that are due. What this server cannot claim (TREASURY_AUTO=0, Fate's
// balance below FATE_MIN_STRK, or a failed attempt) is listed by pending() so
// the owner page can add the claims to the owner's next transaction.
import type { ChainAdapter, ChainRound } from './chain.ts';

// Seconds past finalize_after before a claim is sent, so the block that runs
// it is surely past the challenge window.
export const CLAIM_MARGIN = 30;
// After a failed attempt, wait this long before the server tries again.
export const RETRY_MS = 10 * 60_000;
// How often the forfeit balance is read.
const FORFEIT_CHECK_MS = 10 * 60_000;

type Due = Pick<ChainRound, 'status' | 'finalizeAfter' | 'treasuryClaimed'>;

// Is this round's treasury share claimable right now (nowS: chain time)?
export function treasuryDue(c: Due, nowS: number, margin = CLAIM_MARGIN): boolean {
  return c.status === 'result' && !c.treasuryClaimed && nowS >= c.finalizeAfter + margin;
}

// No claim will ever be needed: claimed already, or cancelled (no treasury share).
export function treasuryClosed(c: Due): boolean {
  return c.treasuryClaimed || c.status === 'cancelled';
}

export interface TreasuryOptions {
  chain: ChainAdapter;
  auto: boolean; // TREASURY_AUTO: the server sends the claims itself
}

export class TreasuryKeeper {
  private done = new Set<string>();
  private due = new Set<string>();
  private failedAt = new Map<string, number>();
  private forfeitWei = 0n;
  private forfeitAt = 0;
  private forfeitFailedAt = 0;
  private busy = false;
  private o: TreasuryOptions;

  constructor(o: TreasuryOptions) {
    this.o = o;
  }

  // Round ids the owner page should claim in its next transaction: due, and
  // not about to be claimed by this server.
  pending(fateLow: boolean): string[] {
    return [...this.due].filter((id) => !this.o.auto || fateLow || this.failedAt.has(id)).sort((a, b) => Number(BigInt(a) - BigInt(b)));
  }

  // Forfeits wait on-chain and this server will not claim them soon.
  forfeitsPending(fateLow: boolean): boolean {
    return this.forfeitWei > 0n && (!this.o.auto || fateLow || this.forfeitFailedAt > 0);
  }

  // Re-reads from the chain what pending() and forfeitsPending() are about to
  // list, so a claim made in the last minute (by the owner page or by this
  // server) is never listed again: a claim that is already done would revert
  // the owner's whole transaction, room included. Usually nothing is pending.
  async refresh(fateLow: boolean): Promise<void> {
    for (const id of this.pending(fateLow)) {
      try {
        if (treasuryClosed(await this.o.chain.getRound(id, 0))) this.finish(id);
      } catch {
        /* keep it listed; the next refresh reads it again */
      }
    }
    if (this.forfeitsPending(fateLow) && this.o.chain.forfeits) {
      try {
        this.forfeitWei = await this.o.chain.forfeits();
      } catch {
        /* keep the last value */
      }
    }
  }

  async tick(rounds: Iterable<{ roundId: string; chainInfo: ChainRound | null }>, fateLow: boolean): Promise<void> {
    const chain = this.o.chain;
    if (this.busy || !chain.claimTreasury) return;
    this.busy = true;
    try {
      const nowS = await chain.now();
      const list = [...rounds];
      // A round whose runner is gone can no longer be read here: stop listing it.
      const present = new Set(list.map((r) => r.roundId));
      for (const id of [...this.due]) if (!present.has(id)) this.due.delete(id);
      for (const r of list) {
        const id = r.roundId;
        const c = r.chainInfo;
        if (!c || this.done.has(id)) continue;
        if (treasuryClosed(c)) {
          this.finish(id);
          continue;
        }
        if (!treasuryDue(c, nowS)) continue;
        this.due.add(id);
        if (!this.o.auto || fateLow) continue;
        const failed = this.failedAt.get(id);
        if (failed !== undefined && Date.now() - failed < RETRY_MS) continue;
        try {
          await chain.claimTreasury(id);
          this.finish(id);
          console.log(`[treasury] round ${id}: treasury share claimed`);
        } catch (e) {
          // Also the case when the owner claimed it first: the next chain read
          // shows treasury_claimed and closes the round.
          this.failedAt.set(id, Date.now());
          console.warn(`[treasury] round ${id}: claim failed, next try in ${RETRY_MS / 60_000} minutes:`, (e as Error).message);
        }
      }
      await this.forfeits(fateLow);
    } finally {
      this.busy = false;
    }
  }

  private finish(id: string): void {
    this.done.add(id);
    this.due.delete(id);
    this.failedAt.delete(id);
  }

  private async forfeits(fateLow: boolean): Promise<void> {
    const chain = this.o.chain;
    if (!chain.forfeits || !chain.claimForfeits || Date.now() - this.forfeitAt < FORFEIT_CHECK_MS) return;
    this.forfeitAt = Date.now();
    this.forfeitWei = await chain.forfeits();
    if (this.forfeitWei === 0n) {
      this.forfeitFailedAt = 0;
      return;
    }
    if (!this.o.auto || fateLow) return;
    if (this.forfeitFailedAt && Date.now() - this.forfeitFailedAt < RETRY_MS) return;
    try {
      await chain.claimForfeits();
      this.forfeitWei = 0n;
      this.forfeitFailedAt = 0;
      console.log('[treasury] Antidote forfeits claimed');
    } catch (e) {
      this.forfeitFailedAt = Date.now();
      console.warn('[treasury] claim_forfeits failed:', (e as Error).message);
    }
  }
}
