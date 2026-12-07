import { feltHash, passPrice, lanternPrice, itemPrice } from '@curse/engine';
import type { GameConfig } from '@curse/engine';
import type { ChainAdapter, ChainRound, ChainTiming, PlayerChain, Prices, Purchase, PurchaseKind, RoundStatus } from './chain.ts';

const WEI = 10n ** 18n;
const toWei = (strk: number) => BigInt(Math.round(strk * 1000)) * (WEI / 1000n);

interface Bought {
  passes: number;
  lanterns: number;
  charm: number;
  mirror: number;
  smoke: number;
}

interface LocalRound {
  id: string;
  status: RoundStatus;
  startTime: number;
  players: string[];
  pool: bigint;
  openTime: number;
  openEpoch: number;
  committed: boolean;
  gameOver: boolean;
  lastProgress: number;
  finalizeAfter: number;
  seed: string | null;
  nightMarket: boolean;
  bought: Map<string, Bought>;
  paid: Map<string, bigint>;
  purchases: Purchase[];
  eliminated: Set<number>;
  antidoteBids: Map<string, bigint>;
  antidoteSettled: boolean;
  antidoteVoid: boolean;
  antidoteWinner: string | null;
  commits: Map<number, string>;
  result: { bundleHash: string; amounts: bigint[] } | null;
}

// In-memory stand-in for the CurseGame contract, with the same rules for
// purchases, epochs and the Antidote auction (simplified to open bids).
// Randomness comes from a local secret, so this mode is for development only.
export class LocalChain implements ChainAdapter {
  readonly mode = 'local' as const;
  readonly chainId = 'LOCAL';
  readonly timing: ChainTiming;
  private rounds = new Map<string, LocalRound>();
  private counter = 0;
  private cfg: GameConfig;
  private secret: string;

  constructor(cfg: GameConfig, secret: string, timing: ChainTiming) {
    this.cfg = cfg;
    this.secret = secret;
    this.timing = timing;
  }

  async now(): Promise<number> {
    return Math.floor(Date.now() / 1000);
  }

  async listRoundIds(): Promise<string[]> {
    return [...this.rounds.keys()];
  }

  async getRound(id: string): Promise<ChainRound> {
    const r = this.must(id);
    return {
      id: r.id,
      status: r.status,
      startTime: r.startTime,
      players: [...r.players],
      pool: r.pool,
      minPlayers: this.cfg.minPlayers,
      maxPlayers: this.cfg.maxPlayers,
      openTime: r.openTime,
      openEpoch: r.openEpoch,
      committed: r.committed,
      gameOver: r.gameOver,
      purchaseCount: r.purchases.length,
      lastProgress: r.lastProgress,
      finalizeAfter: r.finalizeAfter,
      antidoteSettled: r.antidoteSettled,
      antidoteVoid: r.antidoteVoid,
      antidoteWinner: r.antidoteWinner,
    };
  }

  async createRound(startTime: number): Promise<string> {
    const id = String(++this.counter);
    const now = Math.floor(Date.now() / 1000);
    this.rounds.set(id, {
      id,
      status: 'open',
      startTime,
      players: [],
      pool: 0n,
      openTime: 0,
      openEpoch: 0,
      committed: false,
      gameOver: false,
      lastProgress: now,
      finalizeAfter: 0,
      seed: null,
      nightMarket: false,
      bought: new Map(),
      paid: new Map(),
      purchases: [],
      eliminated: new Set(),
      antidoteBids: new Map(),
      antidoteSettled: false,
      antidoteVoid: false,
      antidoteWinner: null,
      commits: new Map(),
      result: null,
    });
    return id;
  }

  // ----- player-side calls (the real contract gets these from wallets) -----

  join(id: string, player: string): number {
    const r = this.must(id);
    if (r.status !== 'open') throw new Error('round not open');
    if (r.players.length >= this.cfg.maxPlayers) throw new Error('round full');
    if (r.players.includes(player)) throw new Error('already joined');
    r.players.push(player);
    const fee = toWei(this.cfg.entryFee);
    r.pool += fee;
    r.paid.set(player, fee);
    return r.players.length - 1;
  }

  private livePlayer(r: LocalRound, player: string): number {
    if (r.status !== 'playing') throw new Error('round not playing');
    if (r.gameOver) throw new Error('game over');
    if (r.committed) throw new Error('epoch resolving, retry');
    const index = r.players.indexOf(player);
    if (index < 0) throw new Error('not a player');
    if (r.eliminated.has(index)) throw new Error('eliminated');
    return index;
  }

  private record(r: LocalRound, player: string, index: number, kind: PurchaseKind, qty: number, cost: bigint): Purchase {
    const seq = r.purchases.length;
    const p: Purchase = { ref: `${r.id}:${seq}`, seq, epoch: r.openEpoch, roundId: r.id, player, index, kind, qty, cost };
    r.pool += cost;
    r.paid.set(player, (r.paid.get(player) ?? 0n) + cost);
    r.purchases.push(p);
    return p;
  }

  buy(id: string, player: string, kind: Exclude<PurchaseKind, 'antidote'>, qty: number): Purchase {
    const r = this.must(id);
    const index = this.livePlayer(r, player);
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) throw new Error('bad quantity');
    const b = r.bought.get(player) ?? { passes: 0, lanterns: 0, charm: 0, mirror: 0, smoke: 0 };
    let cost = 0;
    if (kind === 'pass') {
      if (b.passes + qty > this.cfg.maxPassPurchases) throw new Error('pass limit reached');
      for (let i = 0; i < qty; i++) cost += passPrice(this.cfg, b.passes + i);
      b.passes += qty;
    } else if (kind === 'lantern') {
      if (b.lanterns + qty > this.cfg.maxLanterns) throw new Error('lantern limit reached');
      for (let i = 0; i < qty; i++) cost += lanternPrice(this.cfg, b.lanterns + i, b.passes);
      b.lanterns += qty;
    } else if (kind === 'charm' || kind === 'mirror' || kind === 'smoke') {
      for (let i = 0; i < qty; i++) cost += itemPrice(this.cfg, kind, b[kind] + i);
      b[kind] += qty;
    } else throw new Error('unknown item');
    if (r.nightMarket) cost /= 2;
    r.bought.set(player, b);
    return this.record(r, player, index, kind, qty, toWei(cost));
  }

  bidAntidote(id: string, player: string, amountStrk: number): void {
    const r = this.must(id);
    this.livePlayer(r, player);
    const now = Math.floor(Date.now() / 1000);
    if (now < r.openTime + this.timing.antidoteCommitStart || now >= r.openTime + this.timing.antidoteRevealEnd) throw new Error('the auction is not open');
    if (r.antidoteBids.has(player)) throw new Error('already bid');
    if (!(amountStrk > 0)) throw new Error('bad bid');
    r.antidoteBids.set(player, toWei(amountStrk));
  }

  // ----- Fate calls -----

  async startRound(id: string, _playersHash: string, playerCount: number, secretCommit: string): Promise<void> {
    const r = this.must(id);
    if (r.status !== 'open') throw new Error('round not open');
    if (r.players.length < this.cfg.minPlayers) throw new Error('not enough players');
    if (playerCount !== r.players.length) throw new Error('player count changed');
    if (!secretCommit) throw new Error('missing secret commit');
    r.status = 'starting';
    r.lastProgress = Math.floor(Date.now() / 1000);
  }

  async setupSeed(id: string): Promise<string> {
    const r = this.must(id);
    r.seed ??= feltHash('local-setup', this.secret, id);
    return r.seed;
  }

  async openRound(id: string, _stateHash: string, _riskList: number[]): Promise<void> {
    const r = this.must(id);
    if (r.status === 'playing') return;
    if (r.status !== 'starting') throw new Error('round not starting');
    r.status = 'playing';
    r.openTime = Math.floor(Date.now() / 1000);
    r.lastProgress = r.openTime;
  }

  async commitEpoch(id: string, epoch: number, actionsHash: string, purchaseCount: number): Promise<void> {
    const r = this.must(id);
    const prev = r.commits.get(epoch);
    if (prev !== undefined) {
      if (prev !== actionsHash) throw new Error(`epoch ${epoch} already committed with a different hash`);
      return;
    }
    if (r.gameOver) throw new Error('game over');
    if (epoch !== r.openEpoch) throw new Error('wrong epoch');
    if (purchaseCount !== r.purchases.length) throw new Error('purchases changed');
    r.commits.set(epoch, actionsHash);
    r.committed = true;
  }

  async epochRandomness(id: string, epoch: number): Promise<string> {
    const r = this.must(id);
    const committed = r.commits.get(epoch);
    if (!committed) throw new Error('epoch not committed');
    return feltHash('local-epoch', this.secret, id, epoch, committed);
  }

  async finalizeEpoch(id: string, epoch: number, _stateHash: string, _riskList: number[], eliminated: number[], nightMarket: boolean, gameOver: boolean): Promise<void> {
    const r = this.must(id);
    if (r.openEpoch > epoch) return;
    for (const i of eliminated) r.eliminated.add(i);
    r.nightMarket = nightMarket;
    r.gameOver = gameOver;
    r.openEpoch = epoch + 1;
    r.committed = false;
    r.lastProgress = Math.floor(Date.now() / 1000);
  }

  async settleAntidote(id: string): Promise<boolean> {
    const r = this.must(id);
    if (r.antidoteSettled) return true;
    if (r.status !== 'playing' || r.gameOver || r.committed || r.openTime === 0) return false;
    if (Math.floor(Date.now() / 1000) < r.openTime + this.timing.antidoteRevealEnd) return false;
    r.antidoteSettled = true;
    let best: [string, bigint] | null = null;
    for (const [player, bid] of r.antidoteBids) if (!best || bid > best[1]) best = [player, bid];
    if (!best || r.eliminated.has(r.players.indexOf(best[0]))) {
      r.antidoteVoid = true;
      return true;
    }
    r.antidoteWinner = best[0];
    this.record(r, best[0], r.players.indexOf(best[0]), 'antidote', 1, best[1]);
    return true;
  }

  async submitResult(id: string, bundleHash: string, amounts: bigint[]): Promise<void> {
    const r = this.must(id);
    if (r.status === 'result') return;
    if (!r.gameOver) throw new Error('game not over');
    const total = amounts.reduce((a, b) => a + b, 0n);
    const max = (r.pool * BigInt(10000 - this.cfg.payoutBps.treasury)) / 10000n;
    if (total > max) throw new Error('payouts exceed pool share');
    if (!r.antidoteSettled) {
      r.antidoteSettled = true;
      r.antidoteVoid = true;
    }
    r.result = { bundleHash, amounts };
    r.status = 'result';
    r.finalizeAfter = Math.floor(Date.now() / 1000) + this.timing.challengeSeconds;
  }

  async cancelRound(id: string): Promise<void> {
    const r = this.must(id);
    if (r.status === 'open' || r.status === 'starting' || r.status === 'playing') r.status = 'cancelled';
  }

  async purchasesSince(id: string, seen: Set<string>): Promise<Purchase[]> {
    return this.must(id).purchases.filter((p) => !seen.has(p.ref));
  }

  async prices(id: string, player: string): Promise<Prices> {
    const r = this.must(id);
    const b = r.bought.get(player) ?? { passes: 0, lanterns: 0, charm: 0, mirror: 0, smoke: 0 };
    const k = r.nightMarket ? 0.5 : 1;
    return {
      passes: toWei(passPrice(this.cfg, b.passes) * k),
      lantern: toWei(lanternPrice(this.cfg, b.lanterns, b.passes) * k),
      charm: toWei(itemPrice(this.cfg, 'charm', b.charm) * k),
      mirror: toWei(itemPrice(this.cfg, 'mirror', b.mirror) * k),
      smoke: toWei(itemPrice(this.cfg, 'smoke', b.smoke) * k),
    };
  }

  async playerChain(id: string, player: string): Promise<PlayerChain> {
    const r = this.must(id);
    const index = r.players.indexOf(player);
    const bid = r.antidoteBids.get(player) ?? 0n;
    return {
      paid: r.paid.get(player) ?? 0n,
      payout: r.result && index >= 0 ? r.result.amounts[index] : 0n,
      claimed: false,
      antidoteCommitted: bid > 0n,
      antidoteBidHash: '0x0',
      antidoteDeposit: bid,
      antidoteBid: bid,
      antidoteWithdrawn: false,
    };
  }

  private must(id: string): LocalRound {
    const r = this.rounds.get(id);
    if (!r) throw new Error(`no such round ${id}`);
    return r;
  }
}
