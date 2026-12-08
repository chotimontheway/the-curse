import { feltHash } from '@curse/engine';
import type { GameConfig } from '@curse/engine';
import type { ChainAdapter, ChainRound, ChainTiming, PlayerChain, Prices, Purchase, PurchaseKind, RoomBounds, RoundStatus } from './chain.ts';
import { passesCost, lanternsCost, itemsCost, discounted } from './prices.ts';
import type { PriceBps } from './prices.ts';

const WEI = 10n ** 18n;
const toWei = (strk: number) => BigInt(Math.round(strk * 1000)) * (WEI / 1000n);

// The address LocalChain treats as Fate (and owner): rooms it creates seat
// nobody, and it is exempt from the live room caps.
export const LOCAL_FATE = '0xfa7e';

// Mirrors the contract's MAX_LIVE_PER_CREATOR: one live room per wallet.
export const MAX_LIVE_PER_CREATOR = 1;

interface Bought {
  passes: number;
  lanterns: number;
  charm: number;
  mirror: number;
}

interface LocalRound {
  id: string;
  status: RoundStatus;
  startTime: number;
  players: string[];
  pool: bigint;
  entryFee: bigint;
  minPlayers: number;
  maxPlayers: number;
  creator: string;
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

// The contract config LocalChain plays by: room bounds, shop caps and price bps.
export interface LocalRules extends PriceBps {
  minEntryFee: bigint;
  maxEntryFee: bigint;
  minPlayersFloor: number;
  maxPlayersCap: number;
  maxLiveRounds: number;
  maxLobbyLead: number;
  maxPassPurchases: number;
  maxLanterns: number;
  maxCharms: number;
  maxMirrors: number;
  treasuryBps: number;
}

export function localRules(cfg: GameConfig, bounds: Pick<LocalRules, 'minEntryFee' | 'maxEntryFee' | 'minPlayersFloor' | 'maxPlayersCap' | 'maxLiveRounds' | 'maxLobbyLead'>): LocalRules {
  return {
    ...bounds,
    passBps: cfg.passBps,
    passStepBps: cfg.passStepBps,
    lanternBps: cfg.lanternBps,
    charmBps: cfg.charmBps,
    mirrorBps: cfg.mirrorBps,
    maxPassPurchases: cfg.maxPassPurchases,
    maxLanterns: cfg.maxLanterns,
    maxCharms: cfg.maxCharms,
    maxMirrors: cfg.maxMirrors,
    treasuryBps: cfg.payoutBps.treasury,
  };
}

// In-memory stand-in for the CurseGame contract, with the same rules for
// rooms, purchases, epochs and the Antidote auction (simplified to open bids).
// Randomness comes from a local secret, so this mode is for development only.
export class LocalChain implements ChainAdapter {
  readonly mode = 'local' as const;
  readonly chainId = 'LOCAL';
  readonly timing: ChainTiming;
  readonly rules: LocalRules;
  private rounds = new Map<string, LocalRound>();
  private counter = 0;
  private live = 0;
  // Live rooms per creator, as the contract's creator_live map.
  private creatorLive = new Map<string, number>();
  private secret: string;

  constructor(rules: LocalRules, secret: string, timing: ChainTiming) {
    this.rules = rules;
    this.secret = secret;
    this.timing = timing;
  }

  async now(): Promise<number> {
    return Math.floor(Date.now() / 1000);
  }

  async listRoundIds(): Promise<string[]> {
    return [...this.rounds.keys()];
  }

  get liveRounds(): number {
    return this.live;
  }

  // Seats taken right now (the runner's chainInfo may be a few seconds old).
  playerCount(id: string): number {
    return this.must(id).players.length;
  }

  // Live rooms this wallet created.
  liveOf(creator: string): number {
    return this.creatorLive.get(creator) ?? 0;
  }

  // The contract's leave_play: the round leaves both live counts.
  private leavePlay(r: LocalRound): void {
    if (this.live <= 0) throw new Error('live rounds underflow');
    const mine = this.liveOf(r.creator);
    if (mine <= 0) throw new Error('creator rooms underflow');
    this.live--;
    this.creatorLive.set(r.creator, mine - 1);
  }

  async rooms(): Promise<RoomBounds> {
    const c = this.rules;
    return {
      minEntryFee: c.minEntryFee,
      maxEntryFee: c.maxEntryFee,
      minPlayersFloor: c.minPlayersFloor,
      maxPlayersCap: c.maxPlayersCap,
      maxLiveRounds: c.maxLiveRounds,
      maxLobbyLead: c.maxLobbyLead,
      liveRounds: this.live,
    };
  }

  async getRound(id: string): Promise<ChainRound> {
    const r = this.must(id);
    return {
      id: r.id,
      status: r.status,
      startTime: r.startTime,
      players: [...r.players],
      pool: r.pool,
      entryFee: r.entryFee,
      minPlayers: r.minPlayers,
      maxPlayers: r.maxPlayers,
      creator: r.creator,
      openTime: r.openTime,
      openEpoch: r.openEpoch,
      committed: r.committed,
      gameOver: r.gameOver,
      purchaseCount: r.purchases.length,
      lastProgress: r.lastProgress,
      finalizeAfter: r.finalizeAfter,
      treasuryClaimed: false,
      antidoteSettled: r.antidoteSettled,
      antidoteVoid: r.antidoteVoid,
      antidoteWinner: r.antidoteWinner,
    };
  }

  // create_round(start_time, entry_fee, min_players, max_players). A caller
  // other than Fate joins as player 0 and pays the fee in the same call.
  async createRound(startTime: number, entryFee: bigint, minPlayers: number, maxPlayers: number, caller: string = LOCAL_FATE): Promise<string> {
    return this.create(startTime, entryFee, minPlayers, maxPlayers, caller);
  }

  create(startTime: number, entryFee: bigint, minPlayers: number, maxPlayers: number, caller: string = LOCAL_FATE): string {
    const c = this.rules;
    const now = Math.floor(Date.now() / 1000);
    if (entryFee < c.minEntryFee || entryFee > c.maxEntryFee) throw new Error('entry fee out of bounds');
    if (![minPlayers, maxPlayers].every(Number.isInteger)) throw new Error('bad player bounds');
    if (minPlayers < c.minPlayersFloor || minPlayers > maxPlayers || maxPlayers > c.maxPlayersCap) throw new Error('player bounds out of range');
    if (!Number.isInteger(startTime) || startTime < now || startTime > now + c.maxLobbyLead) throw new Error('bad start time');
    // Both caps bind players only: Fate's house rooms always open.
    const mine = this.liveOf(caller);
    if (caller !== LOCAL_FATE) {
      if (this.live >= c.maxLiveRounds) throw new Error('too many live rounds');
      if (mine >= MAX_LIVE_PER_CREATOR) throw new Error('you already have a live room');
    }
    const id = String(++this.counter);
    this.rounds.set(id, {
      id,
      status: 'open',
      startTime,
      players: [],
      pool: 0n,
      entryFee,
      minPlayers,
      maxPlayers,
      creator: caller,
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
    this.live++;
    this.creatorLive.set(caller, mine + 1);
    if (caller !== LOCAL_FATE) this.join(id, caller);
    return id;
  }

  // ----- player-side calls (the real contract gets these from wallets) -----

  join(id: string, player: string): number {
    const r = this.must(id);
    if (r.status !== 'open') throw new Error('round not open');
    if (r.players.length >= r.maxPlayers) throw new Error('round full');
    if (r.players.includes(player)) throw new Error('already joined');
    r.players.push(player);
    r.pool += r.entryFee;
    r.paid.set(player, r.entryFee);
    return r.players.length - 1;
  }

  // The creator may cancel their own open room while nobody else has joined.
  cancelByCreator(id: string, player: string): void {
    const r = this.must(id);
    if (r.status !== 'open') throw new Error('round not open');
    if (r.creator !== player || r.players.length !== 1) throw new Error('only the creator, while alone');
    r.status = 'cancelled';
    this.leavePlay(r);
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

  private boughtOf(r: LocalRound, player: string): Bought {
    return r.bought.get(player) ?? { passes: 0, lanterns: 0, charm: 0, mirror: 0 };
  }

  buy(id: string, player: string, kind: Exclude<PurchaseKind, 'antidote'>, qty: number): Purchase {
    const r = this.must(id);
    const index = this.livePlayer(r, player);
    if (!Number.isInteger(qty) || qty < 1) throw new Error('qty');
    const c = this.rules;
    const b = { ...this.boughtOf(r, player) };
    let cost: bigint;
    if (kind === 'pass') {
      if (b.passes + qty > c.maxPassPurchases) throw new Error('pass limit');
      cost = passesCost(r.entryFee, c, b.passes, qty);
      b.passes += qty;
    } else if (kind === 'lantern') {
      if (b.lanterns + qty > c.maxLanterns) throw new Error('lantern limit');
      cost = lanternsCost(r.entryFee, c, qty);
      b.lanterns += qty;
    } else if (kind === 'charm' || kind === 'mirror') {
      const cap = kind === 'charm' ? c.maxCharms : c.maxMirrors;
      if (b[kind] + qty > cap) throw new Error(`${kind} limit`);
      cost = itemsCost(r.entryFee, c, kind, b[kind], qty);
      b[kind] += qty;
    } else throw new Error('unknown item');
    r.bought.set(player, b);
    return this.record(r, player, index, kind, qty, discounted(cost, r.nightMarket));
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
    if (r.players.length < r.minPlayers) throw new Error('not enough players');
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
    if (r.status !== 'playing') throw new Error('round not playing');
    if (!r.gameOver) throw new Error('game not over');
    const total = amounts.reduce((a, b) => a + b, 0n);
    const max = (r.pool * BigInt(10000 - this.rules.treasuryBps)) / 10000n;
    if (total > max) throw new Error('payouts exceed pool share');
    if (!r.antidoteSettled) {
      r.antidoteSettled = true;
      r.antidoteVoid = true;
    }
    r.result = { bundleHash, amounts };
    r.status = 'result';
    r.finalizeAfter = Math.floor(Date.now() / 1000) + this.timing.challengeSeconds;
    this.leavePlay(r); // the round leaves play
  }

  async cancelRound(id: string): Promise<void> {
    const r = this.must(id);
    if (r.status === 'open' || r.status === 'starting' || r.status === 'playing') {
      r.status = 'cancelled';
      this.leavePlay(r);
    }
  }

  async purchasesSince(id: string, seen: Set<string>): Promise<Purchase[]> {
    return this.must(id).purchases.filter((p) => !seen.has(p.ref));
  }

  async prices(id: string, player: string): Promise<Prices> {
    const r = this.must(id);
    const b = this.boughtOf(r, player);
    const c = this.rules;
    const half = (x: bigint) => discounted(x, r.nightMarket);
    return {
      passes: half(passesCost(r.entryFee, c, b.passes, 1)),
      lantern: half(lanternsCost(r.entryFee, c, 1)),
      charm: half(itemsCost(r.entryFee, c, 'charm', b.charm, 1)),
      mirror: half(itemsCost(r.entryFee, c, 'mirror', b.mirror, 1)),
      charmsBought: b.charm,
      mirrorsBought: b.mirror,
    };
  }

  async playerChain(id: string, player: string): Promise<PlayerChain> {
    const r = this.must(id);
    const index = r.players.indexOf(player);
    const bid = r.antidoteBids.get(player) ?? 0n;
    const b = this.boughtOf(r, player);
    return {
      paid: r.paid.get(player) ?? 0n,
      payout: r.result && index >= 0 ? r.result.amounts[index] : 0n,
      claimed: false,
      antidoteCommitted: bid > 0n,
      antidoteBidHash: '0x0',
      antidoteDeposit: bid,
      antidoteBid: bid,
      antidoteWithdrawn: false,
      charmsBought: b.charm,
      mirrorsBought: b.mirror,
    };
  }

  private must(id: string): LocalRound {
    const r = this.rounds.get(id);
    if (!r) throw new Error(`no such round ${id}`);
    return r;
  }
}
