import { EventEmitter } from 'node:events';
import {
  createRound,
  nextState,
  computePayouts,
  publicView,
  privateView,
  lanternAnswer,
  stateCommitment,
  actionsCommitment,
  actionHash,
  epochSalt,
  bundleHash,
  feltHash,
  aliveIndices,
  sanitizeAction,
  canonicalJson,
  secretCommitment,
  playersHash,
  eventActive,
  BUNDLE_VERSION,
} from '@curse/engine';
import type { Action, GameConfig, PrivateNote, PublicEpochLog, RoundState, CreditKind } from '@curse/engine';
import type { ChainAdapter, ChainRound } from './chain.ts';
import { actionMessageHash, receiptMessageHash, signHash, verifyWithPublicKey, normalizeAddress } from '@curse/protocol';
import type { Sig } from '@curse/protocol';
import type { Store } from './store.ts';

export type Phase = 'lobby' | 'starting' | 'open' | 'resolving' | 'finishing' | 'ended' | 'cancelled';

export interface Receipt {
  roundId: string;
  epoch: number;
  action: Action;
  actionHash: string;
  fateSig: Sig;
}

export interface EpochRecord {
  epoch: number;
  actions: Action[];
  actionsHash: string;
  randomness: string;
  stateHashBefore: string;
  publicLog: PublicEpochLog;
}

interface Session {
  publicKey: string;
  expires: number;
  lastNonce: number;
}

interface Persisted {
  roundId: string;
  // The round's own engine config, resolved once from the chain room and the
  // server settings, and kept for the round's whole life (restarts included):
  // the bundle carries it and the verifier replays with it.
  cfg: GameConfig | null;
  phase: Phase;
  seed: string | null;
  state: RoundState | null;
  stateHash: string | null;
  batch: Action[];
  epochEndsAt: number;
  epochs: EpochRecord[];
  notes: Record<string, { epoch: number; note: PrivateNote }[]>;
  receipts: Record<string, Receipt[]>;
  sessions: Record<string, Session>;
  seen: string[];
  frozen: { epoch: number; actions: Action[]; actionsHash: string; purchaseCount: number; committed: boolean; finalized: boolean } | null;
  bundle: unknown | null;
  result: { ranking: number[]; amounts: string[]; treasury: string; pool: string; bundleHash: string } | null;
}

export interface RunnerOptions {
  roundId: string;
  chain: ChainAdapter;
  // Builds the round's config from its on-chain room. Called once, on the
  // first chain read; the result is persisted.
  makeCfg: (cr: ChainRound) => GameConfig;
  epochMs: number;
  masterSecret: string;
  // Separates secrets per deployment: a new contract restarts round ids at 1,
  // and a round secret must never repeat once a bundle has published it.
  secretScope: string;
  fateReceiptKey: string;
  store: Store;
  // Start a full room before its start time (default true). Off, a full room
  // still waits for start_time, so a posted time stays true.
  startWhenFull?: boolean;
}

// A lobby starts once the minimum has joined and its start time has come, or
// earlier when it is full and startWhenFull is on.
export function readyToStart(players: number, minPlayers: number, maxPlayers: number, startTime: number, now: number, startWhenFull: boolean): boolean {
  return players >= minPlayers && (now >= startTime || (startWhenFull && players >= maxPlayers));
}

export class RoundRunner extends EventEmitter {
  readonly roundId: string;
  private o: RunnerOptions;
  private p: Persisted;
  private busy = false;
  private lastPurchasePoll = 0;
  private chainRound: ChainRound | null = null;

  constructor(o: RunnerOptions) {
    super();
    this.setMaxListeners(1000);
    this.o = o;
    this.roundId = o.roundId;
    const saved = o.store.load(o.roundId) as Persisted | null;
    if (saved && saved.cfg === undefined) saved.cfg = null;
    this.p = saved ?? {
      roundId: o.roundId,
      cfg: null,
      phase: 'lobby',
      seed: null,
      state: null,
      stateHash: null,
      batch: [],
      epochEndsAt: 0,
      epochs: [],
      notes: {},
      receipts: {},
      sessions: {},
      seen: [],
      frozen: null,
      bundle: null,
      result: null,
    };
  }

  get phase(): Phase {
    return this.p.phase;
  }
  get state(): RoundState | null {
    return this.p.state;
  }
  get epochEndsAt(): number {
    return this.p.epochEndsAt;
  }
  get bundle(): unknown | null {
    return this.p.bundle;
  }
  get result() {
    return this.p.result;
  }
  get chainInfo(): ChainRound | null {
    return this.chainRound;
  }
  // The round's config once the room has been read from the chain.
  get config(): GameConfig | null {
    return this.p.cfg;
  }
  private get cfg(): GameConfig {
    if (!this.p.cfg) throw new Error('round config not resolved yet');
    return this.p.cfg;
  }
  get lastLog(): PublicEpochLog | null {
    return this.p.epochs.length ? this.p.epochs[this.p.epochs.length - 1].publicLog : null;
  }

  private roundSecret(): string {
    return feltHash('round-secret', this.o.masterSecret, this.o.secretScope, this.roundId);
  }

  private hashState(s: RoundState): string {
    return stateCommitment(s, epochSalt(this.roundSecret(), this.roundId, s.epoch));
  }

  private save(): void {
    this.o.store.save(this.roundId, this.p);
  }

  // ----- main loop, called every second -----
  private lastChainSig = '';
  private lastChainRead = 0;

  // How often each phase needs a fresh look at the chain.
  private chainEveryMs(): number {
    switch (this.p.phase) {
      case 'ended':
      case 'cancelled':
        return 60_000;
      case 'lobby':
        return 5_000;
      case 'open':
        return 3_000;
      default:
        return 1_000;
    }
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    const due = Date.now() - this.lastChainRead >= this.chainEveryMs();
    const epochDue = this.p.phase === 'open' && Date.now() >= this.p.epochEndsAt;
    if (!due && !epochDue) return;
    this.busy = true;
    try {
      this.lastChainRead = Date.now();
      this.chainRound = await this.o.chain.getRound(this.roundId);
      const cr = this.chainRound;
      if (!this.p.cfg) {
        this.p.cfg = this.o.makeCfg(cr);
        this.save();
      }
      // Lobby arrivals and purchases change the chain view without changing the game state.
      const chainSig = `${cr.status}|${cr.players.length}|${cr.pool}|${cr.antidoteSettled}|${cr.finalizeAfter}`;
      if (chainSig !== this.lastChainSig) {
        this.lastChainSig = chainSig;
        this.emitPublic();
      }
      if (cr.status === 'cancelled') {
        if (this.p.phase !== 'cancelled') {
          this.p.phase = 'cancelled';
          this.save();
          this.emitPublic();
        }
        return;
      }
      if (this.p.phase === 'lobby') await this.maybeStart(cr);
      else if (this.p.phase === 'starting') await this.open();
      else if (this.p.phase === 'resolving') await this.closeEpoch();
      else if (this.p.phase === 'open') {
        await this.pollPurchases();
        if (Date.now() >= this.p.epochEndsAt) await this.closeEpoch();
        else await this.maybeSettleAntidote(cr);
      } else if (this.p.phase === 'finishing') await this.finish();
    } catch (err) {
      this.emit('error', err);
    } finally {
      this.busy = false;
    }
  }

  private async maybeStart(cr: ChainRound): Promise<void> {
    if (cr.status === 'open') {
      const now = await this.o.chain.now();
      if (now >= cr.startTime + this.o.chain.timing.cancelGrace) {
        // The lobby closed without starting: cancel it so everyone can take a refund.
        await this.o.chain.cancelRound(this.roundId);
        this.p.phase = 'cancelled';
        this.save();
        this.emitPublic();
        return;
      }
      if (!readyToStart(cr.players.length, cr.minPlayers, cr.maxPlayers, cr.startTime, now, this.o.startWhenFull ?? true)) return;
      // Read the player list fresh: start_round rejects a stale count.
      const fresh = await this.o.chain.getRound(this.roundId, 0);
      const players = fresh.players.map(normalizeAddress);
      await this.o.chain.startRound(this.roundId, playersHash(players), players.length, secretCommitment(this.roundSecret()));
    } else if (cr.status !== 'starting') {
      // Already past the lobby on-chain, but this server holds no state for it
      // (another server ran it, or the data dir was lost). It cannot be driven
      // from here, so watch it slowly instead of retrying open_round forever.
      console.warn(`[round ${this.roundId}] status ${cr.status} on-chain with no saved state here: watching only`);
      this.p.phase = 'ended';
      this.save();
      this.emitPublic();
      return;
    }
    this.p.phase = 'starting';
    this.save();
    this.emitPublic();
  }

  // The auction settles between epochs, once its reveal phase is over by chain time.
  private lastSettleTry = 0;
  private async maybeSettleAntidote(cr: ChainRound): Promise<void> {
    if (cr.antidoteSettled || cr.gameOver || cr.openTime === 0 || cr.committed) return;
    // Short epochs need a quicker retry, or settling slips a whole epoch.
    if (Date.now() - this.lastSettleTry < Math.min(15_000, Math.max(2_000, this.o.epochMs / 3))) return;
    this.lastSettleTry = Date.now();
    if ((await this.o.chain.now()) < cr.openTime + this.o.chain.timing.antidoteRevealEnd) return;
    if (await this.o.chain.settleAntidote(this.roundId)) await this.pollPurchases(true);
  }

  private async open(): Promise<void> {
    const cr = await this.o.chain.getRound(this.roundId);
    const seed = await this.o.chain.setupSeed(this.roundId);
    const players = cr.players.map(normalizeAddress);
    const s = createRound(this.roundId, players, seed, this.cfg, this.roundSecret());
    const h = this.hashState(s);
    await this.o.chain.openRound(this.roundId, h, s.riskList ?? []);
    this.p.seed = seed;
    this.p.state = s;
    this.p.stateHash = h;
    this.p.batch = [];
    this.p.phase = 'open';
    this.p.epochEndsAt = Date.now() + this.o.epochMs;
    this.save();
    this.emitPublic();
  }

  private async pollPurchases(force = false): Promise<void> {
    if (!force && Date.now() - this.lastPurchasePoll < 2000) return;
    this.lastPurchasePoll = Date.now();
    const seen = new Set(this.p.seen);
    const fresh = await this.o.chain.purchasesSince(this.roundId, seen);
    const epoch = this.p.state?.epoch;
    for (const pu of fresh) {
      if (epoch !== undefined && pu.epoch !== epoch) this.emit('error', new Error(`purchase ${pu.ref} is from epoch ${pu.epoch} but epoch ${epoch} is open`));
      this.p.seen.push(pu.ref);
      const kind: CreditKind = pu.kind;
      this.p.batch.push({ t: 'credit', p: pu.index, kind, qty: pu.qty, ref: pu.ref });
      this.emit('private', pu.index);
    }
    if (fresh.length) this.save();
  }

  private async closeEpoch(): Promise<void> {
    const s = this.p.state!;
    const e = s.epoch;
    if (this.p.phase !== 'resolving') {
      this.p.phase = 'resolving';
      this.emitPublic();
    }
    // Freeze the batch once; everything after this point is idempotent so a
    // failed chain call is simply retried on the next tick.
    if (this.p.frozen && this.p.frozen.epoch === e && !this.p.frozen.committed) {
      // A purchase (or an Antidote settle) landed after the freeze: start over.
      const cr = await this.o.chain.getRound(this.roundId, 0);
      if (!cr.committed && cr.purchaseCount !== this.p.frozen.purchaseCount) this.p.frozen = null;
    }
    if (!this.p.frozen || this.p.frozen.epoch !== e) {
      const cr = await this.o.chain.getRound(this.roundId, 0);
      await this.maybeSettleAntidote(cr);
      await this.pollPurchases(true);
      const count = (await this.o.chain.getRound(this.roundId, 0)).purchaseCount;
      // Every purchase must be in this batch; the RPC may lag a few seconds behind.
      if (this.p.seen.length < count) throw new Error(`waiting for ${count - this.p.seen.length} purchase event(s) to show up`);
      const actions = this.p.batch.slice();
      this.p.frozen = { epoch: e, actions, actionsHash: actionsCommitment(this.roundId, e, actions), purchaseCount: count, committed: false, finalized: false };
      this.save();
    }
    const fz = this.p.frozen;
    if (!fz.committed) {
      await this.o.chain.commitEpoch(this.roundId, e, fz.actionsHash, fz.purchaseCount);
      fz.committed = true;
      this.save();
    }
    const actions = fz.actions;
    const aHash = fz.actionsHash;
    const randomness = await this.o.chain.epochRandomness(this.roundId, e);
    const res = nextState(s, actions, randomness, this.cfg, { secret: this.roundSecret() });
    const next = res.state;
    const nextHash = this.hashState(next);
    const night = next.event?.kind === 'nightMarket' && next.event.startEpoch <= next.epoch && next.event.endEpoch >= next.epoch;
    if (!fz.finalized) {
      await this.o.chain.finalizeEpoch(this.roundId, e, nextHash, next.riskList ?? [], res.publicLog.eliminated, night, next.ended);
      fz.finalized = true;
      this.save();
    }
    // Nothing can be bought while an epoch resolves, so nothing should be left over.
    const late = this.p.batch.slice(actions.length);
    this.p.frozen = null;

    this.p.epochs.push({ epoch: e, actions, actionsHash: aHash, randomness, stateHashBefore: this.p.stateHash!, publicLog: res.publicLog });
    for (const [pi, list] of Object.entries(res.privateNotes)) {
      const addr = next.players[Number(pi)].addr;
      const bucket = (this.p.notes[addr] ??= []);
      for (const note of list) {
        if (note.t === 'lantern') continue; // already delivered instantly
        bucket.push({ epoch: e, note });
      }
    }
    this.p.state = next;
    this.p.stateHash = nextHash;
    this.p.batch = late;
    this.p.phase = next.ended ? 'finishing' : 'open';
    this.p.epochEndsAt = Date.now() + this.o.epochMs;
    this.save();
    this.emit('epoch', res.publicLog);
    this.emitPublic();
    for (const pi of Object.keys(res.privateNotes)) this.emit('private', Number(pi));
    if (next.ended) await this.finish();
  }

  private async finish(): Promise<void> {
    if (this.p.result) {
      this.p.phase = 'ended';
      return;
    }
    const s = this.p.state!;
    // submit_result voids an auction that is still running, so nothing waits on its clock.
    const cr = await this.o.chain.getRound(this.roundId, 0);
    const payout = computePayouts(s, cr.pool, this.cfg);
    const bundle = {
      version: BUNDLE_VERSION,
      roundId: this.roundId,
      chainId: this.o.chain.chainId,
      config: this.cfg,
      players: s.players.map((p) => p.addr),
      seed: this.p.seed,
      roundSecret: this.roundSecret(),
      initialStateHash: this.p.epochs[0]?.stateHashBefore ?? this.p.stateHash,
      epochs: this.p.epochs.map((r) => ({ epoch: r.epoch, actions: r.actions, actionsHash: r.actionsHash, randomness: r.randomness, stateHashBefore: r.stateHashBefore, riskListAfter: r.publicLog.nextRiskList, eliminated: r.publicLog.eliminated })),
      finalStateHash: this.p.stateHash,
      pool: cr.pool.toString(),
      ranking: payout.ranking,
      amounts: payout.amounts.map(String),
      treasury: payout.treasury.toString(),
    };
    const bHash = bundleHash(bundle);
    await this.o.chain.submitResult(this.roundId, bHash, payout.amounts);
    this.p.bundle = bundle;
    this.p.result = { ranking: payout.ranking, amounts: payout.amounts.map(String), treasury: payout.treasury.toString(), pool: cr.pool.toString(), bundleHash: bHash };
    this.p.phase = 'ended';
    this.save();
    this.emitPublic();
  }

  // ----- sessions and actions -----

  setSession(player: string, publicKey: string, expires: number): void {
    const addr = normalizeAddress(player);
    const prev = this.p.sessions[addr];
    this.p.sessions[addr] = { publicKey, expires, lastNonce: prev?.publicKey === publicKey ? prev.lastNonce : 0 };
    this.save();
  }

  hasSession(player: string): boolean {
    const s = this.p.sessions[normalizeAddress(player)];
    return !!s && s.expires * 1000 > Date.now();
  }

  verifyRead(player: string, msgHash: string, sig: Sig): boolean {
    const s = this.p.sessions[normalizeAddress(player)];
    return !!s && s.expires * 1000 > Date.now() && verifyWithPublicKey(msgHash, sig, s.publicKey);
  }

  async refreshChain(): Promise<void> {
    this.chainRound = await this.o.chain.getRound(this.roundId);
  }

  indexOf(player: string): number {
    const s = this.p.state;
    if (s) return s.players.findIndex((p) => p.addr === normalizeAddress(player));
    return this.chainRound ? this.chainRound.players.map(normalizeAddress).indexOf(normalizeAddress(player)) : -1;
  }

  // Signed action from a player (session key).
  submitSigned(player: string, epoch: number, nonce: number, raw: unknown, sig: Sig) {
    const addr = normalizeAddress(player);
    const sess = this.p.sessions[addr];
    if (!sess || sess.expires * 1000 < Date.now()) throw new Error('no valid session, sign in again');
    if (!Number.isSafeInteger(nonce) || nonce <= sess.lastNonce) throw new Error('stale nonce');
    if (!Array.isArray(sig) || sig.length !== 2) throw new Error('bad signature');
    // Only exact, well-formed actions are accepted: the signed bytes are the stored bytes.
    const action = sanitizeAction(raw, this.p.state?.players.length ?? 0);
    if (!action || canonicalJson(action) !== canonicalJson(raw)) throw new Error('malformed action');
    const idx = this.indexOf(addr);
    if (idx < 0) throw new Error('not a player in this round');
    if (action.p !== idx) throw new Error('action is for another player');
    const aHash = actionHash(this.roundId, epoch, action);
    if (!verifyWithPublicKey(actionMessageHash(this.roundId, epoch, nonce, aHash), sig, sess.publicKey)) throw new Error('bad signature');
    sess.lastNonce = nonce;
    return this.submit(addr, epoch, action);
  }

  // Validates against the open epoch and queues the action. Also used by bots.
  submit(addr: string, epoch: number, raw: Action): { receipt: Receipt; lantern?: { target: number; holds: boolean } } {
    const s = this.p.state;
    if (this.p.phase !== 'open' || !s) throw new Error('the round is not accepting actions right now');
    if (epoch !== s.epoch) throw new Error(`epoch ${epoch} is closed, current epoch is ${s.epoch}`);
    const action = sanitizeAction(raw, s.players.length);
    if (!action) throw new Error('malformed action');
    if (action.t === 'credit') throw new Error('credits come from the chain');
    // Known now: will the next list be hidden? Then a haunt cannot work.
    const next = s.epoch + 1;
    const hiddenNext = s.darkness || eventActive(s, 'fog', next) || (s.upcomingEvent?.kind === 'fog' && s.upcomingEvent.startEpoch === next);
    const me = s.players[action.p];
    if (!me || me.addr !== addr) throw new Error('unknown player');
    const mine = this.p.batch.filter((a) => a.p === action.p);
    const credited = (k: string) => mine.filter((a) => a.t === 'credit' && a.kind === k).reduce((n, a) => n + (a as { qty: number }).qty, 0);
    const target = 'target' in action ? s.players[action.target] : undefined;
    let lantern: { target: number; holds: boolean } | undefined;

    switch (action.t) {
      case 'pass':
        if (!me.alive) throw new Error('ghosts cannot pass');
        if (!me.cards.includes(action.target)) throw new Error('you can only pass to one of your cards');
        break;
      case 'accuse':
        if (!me.alive) throw new Error('ghosts cannot accuse');
        if (!target?.alive || action.target === action.p) throw new Error('bad target');
        if (mine.some((a) => a.t === 'accuse')) throw new Error('one accusation per epoch');
        break;
      case 'lantern': {
        if (!me.alive) throw new Error('ghosts cannot use lanterns');
        if (!target?.alive) throw new Error('bad target');
        const left = me.lanterns + credited('lantern') - mine.filter((a) => a.t === 'lantern').length;
        if (left < 1) throw new Error('no lantern left');
        lantern = { target: action.target, holds: lanternAnswer(s, action.target) };
        break;
      }
      case 'useItem': {
        if (!me.alive) throw new Error('ghosts cannot use items');
        if (!Object.hasOwn(me.items, action.item)) throw new Error('unknown item');
        // Every use needs stock: items held plus purchases credited this epoch.
        const have = me.items[action.item] + credited(action.item);
        if (have < 1) throw new Error('you do not have that item');
        if (mine.some((a) => a.t === 'useItem' && a.item === action.item)) throw new Error('already used this epoch');
        break;
      }
      case 'haunt':
      case 'predict':
        if (me.alive) throw new Error('only ghosts can do that');
        if (!target?.alive) throw new Error('bad target');
        if (action.t === 'haunt' && hiddenNext) throw new Error('the next list is hidden, a haunt would do nothing');
        if (mine.some((a) => a.t === action.t)) throw new Error(`one ${action.t} per epoch`);
        break;
      case 'setAbsence':
        break;
      default:
        throw new Error('unknown action');
    }
    this.p.batch.push(action);
    const aHash = actionHash(this.roundId, epoch, action);
    const receipt: Receipt = { roundId: this.roundId, epoch, action, actionHash: aHash, fateSig: signHash(receiptMessageHash(this.roundId, epoch, aHash), this.o.fateReceiptKey) };
    (this.p.receipts[addr] ??= []).push(receipt);
    if (lantern) (this.p.notes[addr] ??= []).push({ epoch, note: { t: 'lantern', ...lantern } });
    this.save();
    this.emit('private', action.p);
    return { receipt, lantern };
  }

  // ----- views -----

  publicSnapshot() {
    const s = this.p.state;
    const cr = this.chainRound;
    return {
      roundId: this.roundId,
      phase: this.p.phase,
      epochEndsAt: this.p.epochEndsAt,
      epochMs: this.o.epochMs,
      chain: cr
        ? {
            status: cr.status,
            startTime: cr.startTime,
            players: cr.players.map(normalizeAddress),
            pool: cr.pool.toString(),
            minPlayers: cr.minPlayers,
            maxPlayers: cr.maxPlayers,
            entryFee: cr.entryFee.toString(),
            creator: normalizeAddress(cr.creator),
            openTime: cr.openTime,
            lastProgress: cr.lastProgress,
            finalizeAfter: cr.finalizeAfter,
            gameOver: cr.gameOver,
            antidoteSettled: cr.antidoteSettled,
            antidoteVoid: cr.antidoteVoid,
            antidoteWinner: cr.antidoteWinner,
          }
        : null,
      game: s ? publicView(s) : null,
      lastLogs: this.p.epochs.slice(-12).map((r) => r.publicLog),
      pendingActions: this.p.batch.filter((a) => a.t !== 'credit').length,
      result: this.p.result,
      stateHash: this.p.stateHash,
    };
  }

  privateSnapshot(player: string) {
    const addr = normalizeAddress(player);
    const s = this.p.state;
    const idx = this.indexOf(addr);
    const ended = this.p.phase === 'ended';
    const notes = (this.p.notes[addr] ?? []).filter((n) => ended || n.note.t !== 'prediction');
    const pending = this.p.batch.filter((a) => a.p === idx);
    return {
      index: idx,
      view: s && idx >= 0 ? privateView(s, idx) : null,
      pending,
      notes: notes.slice(-60),
      receipts: (this.p.receipts[addr] ?? []).slice(-30),
      payout: this.p.result && idx >= 0 ? this.p.result.amounts[idx] : null,
    };
  }

  aliveCount(): number {
    return this.p.state ? aliveIndices(this.p.state).length : 0;
  }

  private emitPublic(): void {
    this.emit('public', this.publicSnapshot());
  }
}
