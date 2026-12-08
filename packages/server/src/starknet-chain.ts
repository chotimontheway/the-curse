import { Account, RpcProvider, hash, num, shortString, uint256 } from 'starknet';
import type { Call } from 'starknet';
import { normalizeAddress } from '@curse/protocol';
import type { ChainAdapter, ChainRound, ChainTiming, PlayerChain, Prices, Purchase, PurchaseKind, RoomBounds, RoundStatus } from './chain.ts';
import { passesCost, lanternsCost, itemsCost, discounted } from './prices.ts';

// Talks to the CurseGame contract. Fate signs every state transition with its
// own account. Views are parsed by hand from the raw felts so the server does
// not depend on an ABI file staying in sync.

const STATUS: RoundStatus[] = ['open', 'open', 'starting', 'playing', 'result', 'frozen', 'cancelled'];
// Purchased.kind: 0 pass, 1 charm, 2 mirror, 4 lantern. Id 3 (the old Smoke) no longer exists.
const KIND: Record<number, PurchaseKind> = { 0: 'pass', 1: 'charm', 2: 'mirror', 4: 'lantern' };
const SEL_PURCHASED = hash.getSelectorFromName('Purchased');
const SEL_ANTIDOTE_WON = hash.getSelectorFromName('AntidoteWon');
const SEL_ROUND_CREATED = hash.getSelectorFromName('RoundCreated');
const SETUP_TAG = shortString.encodeShortString('setup');
// set_room_bounds may change these Config fields at any time; nothing else in
// the config changes after deploy that the server relies on.
const BOUND_KEYS = ['minEntryFee', 'maxEntryFee', 'minPlayersFloor', 'maxPlayersCap', 'maxLiveRounds', 'maxLobbyLead', 'challengeSeconds'] as const;
// get_config is read again at most this often.
const CONFIG_MIN_AGE_MS = 15_000;

// Field order of the Cairo Config struct. get_config returns it flat: every
// later field shifts if this order is wrong.
export interface ContractConfig {
  owner: string;
  fate: string;
  token: string;
  treasury: string;
  minEntryFee: bigint;
  maxEntryFee: bigint;
  minPlayersFloor: number;
  maxPlayersCap: number;
  maxLiveRounds: number;
  maxLobbyLead: number;
  passBps: number;
  passStepBps: number;
  lanternBps: number;
  charmBps: number;
  mirrorBps: number;
  maxPassPurchases: number;
  maxLanterns: number;
  maxCharms: number;
  maxMirrors: number;
  treasuryBps: number;
  challengeSeconds: number;
  cancelGrace: number;
  stallTimeout: number;
  antidoteCommitStart: number;
  antidoteCommitEnd: number;
  antidoteRevealEnd: number;
  randomnessDelay: number;
}

interface RawRound {
  status: number;
  startTime: number;
  playerCount: number;
  pool: bigint;
  setupBlock: number;
  seed: string;
  openTime: number;
  openEpoch: number;
  committed: boolean;
  nightMarket: boolean;
  lastProgress: number;
  finalizeAfter: number;
  treasuryClaimed: boolean;
  antidoteWinner: string;
  antidoteSettled: boolean;
  purchaseCount: number;
  gameOver: boolean;
  antidoteVoid: boolean;
  entryFee: bigint;
  minPlayers: number;
  maxPlayers: number;
  creator: string;
}

interface RawStats {
  passes: number;
  lanterns: number;
  paid: bigint;
  payout: bigint;
  claimed: boolean;
  bidHash: bigint;
  deposit: bigint;
  bid: bigint;
  withdrawn: boolean;
  charms: number;
  mirrors: number;
}

class Reader {
  private i = 0;
  private f: string[];
  constructor(f: string[]) {
    this.f = f;
  }
  felt(): bigint {
    if (this.i >= this.f.length) throw new Error('short contract response');
    return BigInt(this.f[this.i++]);
  }
  n(): number {
    return Number(this.felt());
  }
  bool(): boolean {
    return this.felt() !== 0n;
  }
  hex(): string {
    return num.toHex(this.felt());
  }
  u256(): bigint {
    const low = this.felt();
    const high = this.felt();
    return low + (high << 128n);
  }
}

export interface StarknetChainOptions {
  provider: RpcProvider;
  gameAddress: string;
  fateAddress: string;
  fatePrivateKey: string;
  startBlock?: number;
  pollMs?: number;
  log?: (msg: string) => void;
}

export class StarknetChain implements ChainAdapter {
  readonly mode = 'starknet' as const;
  chainId = '';
  private provider: RpcProvider;
  private account: Account;
  private game: string;
  private o: StarknetChainOptions;
  private cfg: ContractConfig | null = null;
  private cfgAt = 0;
  private cfgPending: Promise<void> | null = null;
  private players = new Map<string, string[]>();
  private roundCache = new Map<string, { at: number; raw: RawRound }>();
  private liveCache = { at: 0, n: 0 };
  private statsCache = new Map<string, { at: number; st: RawStats }>();
  private clock = { at: 0, ts: 0 };
  private cursor = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: StarknetChainOptions) {
    this.o = o;
    this.provider = o.provider;
    this.game = normalizeAddress(o.gameAddress);
    this.account = new Account({ provider: o.provider, address: o.fateAddress, signer: o.fatePrivateKey });
  }

  async init(): Promise<ContractConfig> {
    this.chainId = shortString.decodeShortString(await this.provider.getChainId());
    this.cfg = await this.readConfig();
    this.cfgAt = Date.now();
    if (normalizeAddress(this.cfg.fate) !== normalizeAddress(this.o.fateAddress)) {
      throw new Error(`FATE_ADDRESS ${this.o.fateAddress} is not the contract's fate (${this.cfg.fate})`);
    }
    return this.cfg;
  }

  get config(): ContractConfig {
    if (!this.cfg) throw new Error('call init() first');
    return this.cfg;
  }

  get timing(): ChainTiming {
    const c = this.config;
    return {
      challengeSeconds: c.challengeSeconds,
      cancelGrace: c.cancelGrace,
      stallTimeout: c.stallTimeout,
      antidoteCommitStart: c.antidoteCommitStart,
      antidoteCommitEnd: c.antidoteCommitEnd,
      antidoteRevealEnd: c.antidoteRevealEnd,
    };
  }

  // ----- raw access -----

  private async view(entrypoint: string, calldata: (string | number | bigint)[] = []): Promise<Reader> {
    const out = await this.provider.callContract({ contractAddress: this.game, entrypoint, calldata: calldata.map((x) => num.toHex(x)) });
    return new Reader(out as string[]);
  }

  // All Fate transactions go through one queue so nonces never collide.
  private send(entrypoint: string, calldata: (string | number | bigint)[]): Promise<TxReceipt> {
    const call: Call = { contractAddress: this.game, entrypoint, calldata: calldata.map((x) => num.toHex(x)) };
    const run = async (): Promise<TxReceipt> => {
      const { transaction_hash } = await this.account.execute(call);
      const receipt = (await this.provider.waitForTransaction(transaction_hash, { retryInterval: 2000 })) as unknown as TxReceipt;
      if (receipt.execution_status && receipt.execution_status !== 'SUCCEEDED') {
        // reverted: the transaction landed and changed nothing (callers may retry at once).
        throw Object.assign(new Error(`${entrypoint} reverted: ${receipt.revert_reason ?? 'unknown reason'} (${transaction_hash})`), { reverted: true });
      }
      this.o.log?.(`${entrypoint} ok ${transaction_hash}`);
      return { ...receipt, transaction_hash };
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async readConfig(): Promise<ContractConfig> {
    const r = await this.view('get_config');
    return {
      owner: r.hex(),
      fate: r.hex(),
      token: r.hex(),
      treasury: r.hex(),
      minEntryFee: r.u256(),
      maxEntryFee: r.u256(),
      minPlayersFloor: r.n(),
      maxPlayersCap: r.n(),
      maxLiveRounds: r.n(),
      maxLobbyLead: r.n(),
      passBps: r.n(),
      passStepBps: r.n(),
      lanternBps: r.n(),
      charmBps: r.n(),
      mirrorBps: r.n(),
      maxPassPurchases: r.n(),
      maxLanterns: r.n(),
      maxCharms: r.n(),
      maxMirrors: r.n(),
      treasuryBps: r.n(),
      challengeSeconds: r.n(),
      cancelGrace: r.n(),
      stallTimeout: r.n(),
      antidoteCommitStart: r.n(),
      antidoteCommitEnd: r.n(),
      antidoteRevealEnd: r.n(),
      randomnessDelay: r.n(),
    };
  }

  private async rawRound(id: string, maxAgeMs = 1500): Promise<RawRound> {
    const c = this.roundCache.get(id);
    if (c && Date.now() - c.at < maxAgeMs) return c.raw;
    const r = await this.view('get_round', [id]);
    const status = r.n();
    const startTime = r.n();
    const playerCount = r.n();
    const pool = r.u256();
    const setupBlock = r.n();
    r.felt(); // players_hash
    const seed = r.hex();
    const openTime = r.n();
    const openEpoch = r.n();
    const committed = r.bool();
    const nightMarket = r.bool();
    const lastProgress = r.n();
    r.felt(); // result_hash
    const finalizeAfter = r.n();
    r.u256(); // payout_total
    const treasuryClaimed = r.bool();
    r.u256(); // antidote_high
    const antidoteWinner = normalizeAddress(r.hex());
    const antidoteSettled = r.bool();
    r.felt(); // secret_commit
    const purchaseCount = r.n();
    const gameOver = r.bool();
    const antidoteVoid = r.bool();
    // Room fields, appended after antidote_void.
    const entryFee = r.u256();
    const minPlayers = r.n();
    const maxPlayers = r.n();
    const creator = normalizeAddress(r.hex());
    const raw = { status, startTime, playerCount, pool, setupBlock, seed, openTime, openEpoch, committed, nightMarket, lastProgress, finalizeAfter, treasuryClaimed, antidoteWinner, antidoteSettled, purchaseCount, gameOver, antidoteVoid, entryFee, minPlayers, maxPlayers, creator };
    this.roundCache.set(id, { at: Date.now(), raw });
    return raw;
  }

  private async rawStats(id: string, player: string, maxAgeMs = 4000): Promise<RawStats> {
    const key = `${id}|${normalizeAddress(player)}`;
    const c = this.statsCache.get(key);
    if (c && Date.now() - c.at < maxAgeMs) return c.st;
    const r = await this.view('player_stats', [id, player]);
    r.felt(); // index_plus_one
    r.felt(); // eliminated
    const passes = r.n();
    const lanterns = r.n();
    const paid = r.u256();
    const payout = r.u256();
    const claimed = r.bool();
    const bidHash = r.felt();
    const deposit = r.u256();
    const bid = r.u256();
    const withdrawn = r.bool();
    const charms = r.n();
    const mirrors = r.n();
    const st = { passes, lanterns, paid, payout, claimed, bidHash, deposit, bid, withdrawn, charms, mirrors };
    this.statsCache.set(key, { at: Date.now(), st });
    return st;
  }

  private async playerList(id: string, count: number): Promise<string[]> {
    const list = this.players.get(id) ?? [];
    while (list.length < count) {
      const from = list.length;
      const batch = Array.from({ length: Math.min(20, count - from) }, (_, k) => from + k);
      const got = await Promise.all(batch.map(async (i) => normalizeAddress((await this.view('player_at', [id, i])).hex())));
      list.push(...got);
    }
    this.players.set(id, list);
    return list;
  }

  private async epochInfo(id: string, epoch: number) {
    const r = await this.view('get_epoch', [id, epoch]);
    return { actionsHash: r.hex(), commitBlock: r.n(), randomness: r.hex(), stateHash: r.hex(), finalized: r.bool() };
  }

  private async waitForBlock(target: number, what: string): Promise<void> {
    const deadline = Date.now() + 20 * 60_000;
    for (;;) {
      const b = await this.provider.getBlockNumber();
      if (b >= target) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for block ${target} (${what})`);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 3000));
    }
  }

  // Same formula as the contract's block_randomness:
  // poseidon(block_hash(after_block + 1), round, tag)
  private async blockRandomness(id: string, tag: string | number, afterBlock: number): Promise<string> {
    await this.waitForBlock(afterBlock + this.config.randomnessDelay, `randomness for round ${id}`);
    const block = (await this.provider.getBlockWithTxHashes(afterBlock + 1)) as { block_hash?: string };
    if (!block.block_hash) throw new Error(`block ${afterBlock + 1} has no hash yet`);
    return num.toHex(hash.computePoseidonHashOnElements([block.block_hash, id, tag]));
  }

  // ----- ChainAdapter -----

  // The last 100 rounds. The contract caps live rounds far below that, so no
  // live round can drop out of the window.
  async listRoundIds(): Promise<string[]> {
    const n = (await this.view('round_count')).n();
    const from = Math.max(1, n - 99);
    return Array.from({ length: Math.max(0, n - from + 1) }, (_, k) => String(from + k));
  }

  async getRound(id: string, maxAgeMs?: number): Promise<ChainRound> {
    const raw = await this.rawRound(id, maxAgeMs);
    if (raw.status === 0) throw new Error(`round ${id} does not exist`);
    return {
      id,
      status: STATUS[raw.status],
      startTime: raw.startTime,
      players: await this.playerList(id, raw.playerCount),
      pool: raw.pool,
      entryFee: raw.entryFee,
      minPlayers: raw.minPlayers,
      maxPlayers: raw.maxPlayers,
      creator: raw.creator,
      openTime: raw.openTime,
      openEpoch: raw.openEpoch,
      committed: raw.committed,
      gameOver: raw.gameOver,
      purchaseCount: raw.purchaseCount,
      lastProgress: raw.lastProgress,
      finalizeAfter: raw.finalizeAfter,
      treasuryClaimed: raw.treasuryClaimed,
      antidoteSettled: raw.antidoteSettled,
      antidoteVoid: raw.antidoteVoid,
      antidoteWinner: BigInt(raw.antidoteWinner) === 0n ? null : raw.antidoteWinner,
    };
  }

  // Latest block timestamp, cached for a few seconds.
  async now(): Promise<number> {
    if (Date.now() - this.clock.at < 5000) return this.clock.ts + Math.floor((Date.now() - this.clock.at) / 1000);
    const block = (await this.provider.getBlockWithTxHashes('latest')) as { timestamp?: number };
    this.clock = { at: Date.now(), ts: Number(block.timestamp ?? Math.floor(Date.now() / 1000)) };
    return this.clock.ts;
  }

  async liveRounds(maxAgeMs = 5000): Promise<number> {
    if (Date.now() - this.liveCache.at < maxAgeMs) return this.liveCache.n;
    const n = (await this.view('live_rounds')).n();
    this.liveCache = { at: Date.now(), n };
    return n;
  }

  // Re-reads get_config when the last read is older than maxAgeMs (never more
  // often than CONFIG_MIN_AGE_MS) and takes over the fields set_room_bounds
  // may change. Everything else stays as checked at init. A failed read
  // keeps the last bounds.
  private async freshBounds(maxAgeMs: number): Promise<ContractConfig> {
    if (Date.now() - this.cfgAt < Math.max(maxAgeMs, CONFIG_MIN_AGE_MS)) return this.config;
    this.cfgPending ??= this.readConfig()
      .then((c) => {
        const old = this.config;
        const changed = BOUND_KEYS.filter((k) => old[k] !== c[k]);
        if (changed.length) this.o.log?.(`room bounds changed on-chain: ${changed.map((k) => `${k} ${old[k]} -> ${c[k]}`).join(', ')}`);
        const next: ContractConfig = { ...old };
        for (const k of BOUND_KEYS) (next as unknown as Record<string, unknown>)[k] = c[k];
        this.cfg = next;
      })
      .catch((e) => this.o.log?.(`get_config failed, keeping the last bounds: ${(e as Error).message.slice(0, 200)}`))
      .finally(() => {
        this.cfgAt = Date.now();
        this.cfgPending = null;
      });
    await this.cfgPending;
    return this.config;
  }

  // Fate's balance of the game token (STRK, which also pays Fate's gas), in wei.
  async fateBalance(): Promise<bigint> {
    const out = (await this.provider.callContract({ contractAddress: this.config.token, entrypoint: 'balanceOf', calldata: [num.toHex(this.o.fateAddress)] })) as string[];
    return BigInt(out[0]) + (BigInt(out[1] ?? 0) << 128n);
  }

  async rooms(maxAgeMs = 5000): Promise<RoomBounds> {
    const [c, liveRounds] = await Promise.all([this.freshBounds(maxAgeMs), this.liveRounds(maxAgeMs)]);
    return {
      minEntryFee: c.minEntryFee,
      maxEntryFee: c.maxEntryFee,
      minPlayersFloor: c.minPlayersFloor,
      maxPlayersCap: c.maxPlayersCap,
      maxLiveRounds: c.maxLiveRounds,
      maxLobbyLead: c.maxLobbyLead,
      liveRounds,
    };
  }

  // create_round(start_time, entry_fee, min_players, max_players). Fate is
  // exempt from the creator auto-join. Anyone may create rounds at the same
  // time, so the id comes from this transaction's RoundCreated event.
  async createRound(startTime: number, entryFee: bigint, minPlayers: number, maxPlayers: number): Promise<string> {
    const fee = uint256.bnToUint256(entryFee);
    const rc = await this.send('create_round', [startTime, fee.low, fee.high, minPlayers, maxPlayers]);
    this.liveCache.at = 0;
    const id = roundCreatedId(rc, this.game);
    if (id === null) throw new Error(`create_round ${rc.transaction_hash}: no RoundCreated event in the receipt`);
    return id;
  }

  async startRound(id: string, playersHash: string, playerCount: number, secretCommit: string): Promise<void> {
    const raw = await this.rawRound(id, 0);
    if (raw.status !== 1) return; // already started
    await this.send('start_round', [id, playersHash, playerCount, secretCommit]);
    this.roundCache.delete(id);
  }

  async setupSeed(id: string): Promise<string> {
    const raw = await this.rawRound(id, 0);
    if (raw.status === 3 && BigInt(raw.seed) !== 0n) return raw.seed;
    if (raw.status !== 2) throw new Error(`round ${id} is not starting`);
    return this.blockRandomness(id, SETUP_TAG, raw.setupBlock);
  }

  async openRound(id: string, stateHash: string, riskList: number[]): Promise<void> {
    const raw = await this.rawRound(id, 0);
    if (raw.status === 3) return;
    await this.send('open_round', [id, stateHash, riskList.length, ...riskList]);
    this.roundCache.delete(id);
  }

  async commitEpoch(id: string, epoch: number, actionsHash: string, purchaseCount: number): Promise<void> {
    const info = await this.epochInfo(id, epoch);
    if (info.commitBlock !== 0) {
      if (BigInt(info.actionsHash) !== BigInt(actionsHash)) throw new Error(`epoch ${epoch} already committed with a different hash`);
      return;
    }
    await this.send('commit_epoch', [id, epoch, actionsHash, purchaseCount]);
    this.roundCache.delete(id);
  }

  async epochRandomness(id: string, epoch: number): Promise<string> {
    const info = await this.epochInfo(id, epoch);
    if (info.commitBlock === 0) throw new Error(`epoch ${epoch} not committed`);
    if (BigInt(info.randomness) !== 0n) return info.randomness;
    return this.blockRandomness(id, epoch, info.commitBlock);
  }

  async finalizeEpoch(id: string, epoch: number, stateHash: string, riskList: number[], eliminated: number[], nightMarket: boolean, gameOver: boolean): Promise<void> {
    const raw = await this.rawRound(id, 0);
    if (raw.openEpoch > epoch) return; // already finalized
    await this.send('finalize_epoch', [id, epoch, stateHash, riskList.length, ...riskList, eliminated.length, ...eliminated, nightMarket ? 1 : 0, gameOver ? 1 : 0]);
    this.roundCache.delete(id);
  }

  async settleAntidote(id: string): Promise<boolean> {
    const raw = await this.rawRound(id, 0);
    if (raw.antidoteSettled) return true;
    if (raw.status !== 3 || raw.openTime === 0 || raw.gameOver || raw.committed) return false;
    if ((await this.now()) < raw.openTime + this.config.antidoteRevealEnd) return false;
    await this.send('antidote_settle', [id]);
    this.roundCache.delete(id);
    return true;
  }

  async submitResult(id: string, bundleHash: string, amounts: bigint[]): Promise<void> {
    const raw = await this.rawRound(id, 0);
    if (raw.status === 4) return;
    const flat = amounts.flatMap((a) => {
      const u = uint256.bnToUint256(a);
      return [u.low, u.high];
    });
    await this.send('submit_result', [id, bundleHash, amounts.length, ...flat]);
    this.roundCache.delete(id);
  }

  async cancelRound(id: string): Promise<void> {
    const raw = await this.rawRound(id, 0);
    if (raw.status === 6) return;
    await this.send('cancel_round', [id]);
    this.roundCache.delete(id);
  }

  async claimTreasury(id: string): Promise<void> {
    await this.send('claim_treasury', [id]);
    this.roundCache.delete(id);
  }

  async forfeits(): Promise<bigint> {
    return (await this.view('forfeits')).u256();
  }

  async claimForfeits(): Promise<void> {
    await this.send('claim_forfeits', []);
  }

  async purchasesSince(id: string, seen: Set<string>): Promise<Purchase[]> {
    const players = this.players.get(id) ?? [];
    const latest = await this.provider.getBlockNumber();
    const from = this.cursor.get(id) ?? this.o.startBlock ?? Math.max(0, latest - 50_000);
    const out: Purchase[] = [];
    let token: string | undefined;
    do {
      const chunk = await this.provider.getEvents({
        address: this.game,
        from_block: { block_number: from },
        to_block: { block_number: latest },
        keys: [[SEL_PURCHASED, SEL_ANTIDOTE_WON], [num.toHex(id)]],
        chunk_size: 500,
        ...(token ? { continuation_token: token } : {}),
      });
      for (const e of chunk.events) {
        const d = e.data.map((x) => BigInt(x));
        const sel = BigInt(e.keys[0]);
        const player = normalizeAddress(num.toHex(d[0]));
        const index = Number(d[1]);
        let p: Purchase | null = null;
        if (sel === BigInt(SEL_PURCHASED)) {
          // data: player, index, kind, qty, cost.low, cost.high, epoch, seq
          const kind = KIND[Number(d[2])];
          if (!kind) continue;
          const seq = Number(d[7]);
          p = { ref: `${id}:${seq}`, seq, epoch: Number(d[6]), roundId: id, player, index, kind, qty: Number(d[3]), cost: d[4] + (d[5] << 128n) };
        } else if (sel === BigInt(SEL_ANTIDOTE_WON)) {
          // data: player, index, bid.low, bid.high, epoch, seq
          const seq = Number(d[5]);
          p = { ref: `${id}:${seq}`, seq, epoch: Number(d[4]), roundId: id, player, index, kind: 'antidote', qty: 1, cost: d[2] + (d[3] << 128n) };
        }
        if (!p || seen.has(p.ref) || out.some((x) => x.ref === p.ref)) continue;
        if (players[index] && players[index] !== player) this.o.log?.(`warning: event index ${index} does not match player list`);
        out.push(p);
      }
      token = chunk.continuation_token;
    } while (token);
    // Re-read the last block next time: it is cheap and dedup by ref makes it safe.
    this.cursor.set(id, latest);
    return out.sort((a, b) => a.seq - b.seq);
  }

  async prices(id: string, player: string): Promise<Prices> {
    const c = this.config;
    const raw = await this.rawRound(id, 5000);
    const st = await this.rawStats(id, player);
    const half = (x: bigint) => discounted(x, raw.nightMarket);
    const fee = raw.entryFee;
    return {
      passes: half(passesCost(fee, c, st.passes, 1)),
      lantern: half(lanternsCost(fee, c, 1)),
      charm: half(itemsCost(fee, c, 'charm', st.charms, 1)),
      mirror: half(itemsCost(fee, c, 'mirror', st.mirrors, 1)),
      charmsBought: st.charms,
      mirrorsBought: st.mirrors,
    };
  }

  async playerChain(id: string, player: string): Promise<PlayerChain> {
    const st = await this.rawStats(id, player);
    return {
      paid: st.paid,
      payout: st.payout,
      claimed: st.claimed,
      antidoteCommitted: st.bidHash !== 0n,
      antidoteBidHash: num.toHex(st.bidHash),
      antidoteDeposit: st.deposit,
      antidoteBid: st.bid,
      antidoteWithdrawn: st.withdrawn,
      charmsBought: st.charms,
      mirrorsBought: st.mirrors,
    };
  }
}

interface TxReceipt {
  transaction_hash: string;
  execution_status?: string;
  revert_reason?: string;
  events?: { from_address?: string; keys?: string[]; data?: string[] }[];
}

// RoundCreated { #[key] round, start_time, creator, entry_fee, min_players, max_players }:
// keys = [selector, round].
export function roundCreatedId(rc: { events?: { from_address?: string; keys?: string[] }[] }, game: string): string | null {
  for (const e of rc.events ?? []) {
    if (!e.keys || e.keys.length < 2 || !e.from_address) continue;
    if (normalizeAddress(e.from_address) !== normalizeAddress(game)) continue;
    if (BigInt(e.keys[0]) !== BigInt(SEL_ROUND_CREATED)) continue;
    return BigInt(e.keys[1]).toString();
  }
  return null;
}
