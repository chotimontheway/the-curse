import { createRound, nextState } from './engine.ts';
import { stateCommitment, actionsCommitment, epochSalt, secretCommitment, playersHash } from './commit.ts';
import { computePayouts } from './payouts.ts';
import { canonicalJson } from './hash.ts';
import type { GameConfig } from './config.ts';
import type { Action, CreditKind } from './types.ts';

// Version 2: rooms with their own fee and size, v2 item rules.
export const BUNDLE_VERSION = 2;

export interface RevealBundle {
  version: 2;
  roundId: string;
  chainId: string;
  config: GameConfig;
  players: string[];
  seed: string;
  roundSecret: string;
  initialStateHash: string;
  epochs: {
    epoch: number;
    actions: Action[];
    actionsHash: string;
    randomness: string;
    stateHashBefore: string;
    riskListAfter: number[] | null;
    eliminated: number[];
  }[];
  finalStateHash: string;
  pool: string;
  ranking: number[];
  amounts: string[];
  treasury: string;
}

// One on-chain purchase (Purchased or AntidoteWon event). `ref` is the id the
// credit action carries; `epoch` is the epoch that was open when it landed.
export interface ChainPurchase {
  ref: string;
  epoch: number;
  index: number;
  kind: CreditKind;
  qty: number;
}

// What the chain says happened (read from contract events). Optional: when
// given, every bundle value is also checked against the on-chain record.
export interface ChainRecord {
  seed?: string;
  secretCommit?: string;
  playersHash?: string;
  openStateHash?: string;
  openRiskList?: number[];
  epochs: Map<number, { actionsHash?: string; randomness?: string; stateHash?: string; riskList?: number[]; eliminated?: number[] }>;
  purchases?: ChainPurchase[];
  pool?: string;
  payouts?: string[];
  bundleHash?: string;
  // The room as created on-chain.
  minPlayers?: number;
  maxPlayers?: number;
}

export interface VerifyReport {
  ok: boolean;
  epochsChecked: number;
  errors: string[];
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const feltEq = (a?: string, b?: string) => a !== undefined && b !== undefined && BigInt(a) === BigInt(b);
const creditKey = (c: { ref: string; index: number; kind: string; qty: number }) => `${c.ref}|${c.index}|${c.kind}|${c.qty}`;

// Replays the whole round from the reveal bundle with the same engine the
// server used, and checks every commitment along the way.
export function verifyBundle(b: RevealBundle, chain?: ChainRecord): VerifyReport {
  const errors: string[] = [];
  const err = (m: string) => {
    if (errors.length < 50) errors.push(m);
  };
  const salt = (e: number) => epochSalt(b.roundSecret, b.roundId, e);

  if (chain?.secretCommit && !feltEq(chain.secretCommit, secretCommitment(b.roundSecret))) err('the round secret does not match the commitment posted before the setup block');
  if (chain?.playersHash && !feltEq(chain.playersHash, playersHash(b.players))) err('the player list differs from the one posted on-chain');
  if (chain?.pool !== undefined && BigInt(chain.pool) !== BigInt(b.pool)) err('the pool differs from the on-chain pool');
  if (b.version !== BUNDLE_VERSION) err(`bundle version ${b.version} is not ${BUNDLE_VERSION}: it was made under other rules`);
  if (chain?.minPlayers !== undefined && b.config.minPlayers !== chain.minPlayers) err('the room minimum differs from the on-chain room');
  if (chain?.maxPlayers !== undefined && b.config.maxPlayers !== chain.maxPlayers) err('the room maximum differs from the on-chain room');
  if (b.players.length < b.config.minPlayers || b.players.length > b.config.maxPlayers) err('the player count is outside the room size');

  // Credits can never exceed the shop caps, even when no chain record is given.
  const creditTotals = new Map<string, number>();
  const caps: Partial<Record<CreditKind, number>> = { pass: b.config.maxPassPurchases, lantern: b.config.maxLanterns, charm: b.config.maxCharms, mirror: b.config.maxMirrors, antidote: 1 };
  for (const ep of b.epochs) {
    for (const a of ep.actions) {
      if (a.t !== 'credit') continue;
      const k = a.kind === 'antidote' ? 'antidote' : `${a.p}|${a.kind}`;
      const n = (creditTotals.get(k) ?? 0) + a.qty;
      creditTotals.set(k, n);
      const cap = caps[a.kind];
      if (cap !== undefined && n > cap) err(`epoch ${ep.epoch}: ${a.kind} credits exceed the cap of ${cap}`);
    }
  }

  // Every on-chain purchase must be credited in the epoch it landed in, and no credit may be invented.
  const bought = new Map<number, string[]>();
  for (const p of chain?.purchases ?? []) {
    const list = bought.get(p.epoch) ?? [];
    list.push(creditKey(p));
    bought.set(p.epoch, list);
  }

  let s = createRound(b.roundId, b.players, b.seed, b.config, b.roundSecret);
  const h0 = stateCommitment(s, salt(0));
  if (h0 !== b.initialStateHash) err('initial state hash does not match the setup seed and player list');
  if (chain?.seed && !feltEq(chain.seed, b.seed)) err('seed differs from the on-chain setup randomness');
  if (chain?.openStateHash && !feltEq(chain.openStateHash, h0)) err('initial state hash differs from the one posted on-chain');
  if (chain?.openRiskList && !same(chain.openRiskList, s.riskList ?? [])) err('first At Risk list differs from the on-chain one');

  let checked = 0;
  for (const ep of b.epochs) {
    if (s.ended) {
      err(`the replay ended before epoch ${ep.epoch}: the bundle does not follow the rules`);
      break;
    }
    if (ep.epoch !== s.epoch) {
      err(`epoch ${ep.epoch} is out of order (expected ${s.epoch})`);
      break;
    }
    const before = stateCommitment(s, salt(s.epoch));
    if (before !== ep.stateHashBefore) err(`epoch ${ep.epoch}: state hash mismatch before resolution`);
    const aHash = actionsCommitment(b.roundId, ep.epoch, ep.actions);
    if (aHash !== ep.actionsHash) err(`epoch ${ep.epoch}: actions hash mismatch`);
    const onchain = chain?.epochs.get(ep.epoch);
    if (chain && !onchain) err(`epoch ${ep.epoch}: missing on-chain record`);
    if (onchain?.actionsHash && !feltEq(onchain.actionsHash, aHash)) err(`epoch ${ep.epoch}: actions hash differs from the on-chain commit`);
    if (onchain?.randomness && !feltEq(onchain.randomness, ep.randomness)) err(`epoch ${ep.epoch}: randomness differs from the on-chain value`);
    if (chain?.purchases) {
      const credits = ep.actions.filter((a): a is Extract<Action, { t: 'credit' }> => a.t === 'credit').map((a) => creditKey({ ref: a.ref, index: a.p, kind: a.kind, qty: a.qty }));
      if (!same(credits, bought.get(ep.epoch) ?? [])) err(`epoch ${ep.epoch}: credits do not match the purchases made on-chain in that epoch`);
    }

    const res = nextState(s, ep.actions, ep.randomness, b.config, { secret: b.roundSecret });
    s = res.state;
    const after = stateCommitment(s, salt(s.epoch));
    if (!same(s.riskList, ep.riskListAfter)) err(`epoch ${ep.epoch}: At Risk list does not follow from the rules`);
    if (!same(res.publicLog.eliminated, ep.eliminated)) err(`epoch ${ep.epoch}: eliminations do not follow from the rules`);
    if (onchain?.stateHash && !feltEq(onchain.stateHash, after)) err(`epoch ${ep.epoch}: next state hash differs from the on-chain one`);
    if (onchain?.riskList && !same(onchain.riskList, s.riskList ?? [])) err(`epoch ${ep.epoch}: on-chain At Risk list differs`);
    if (onchain?.eliminated && !same(onchain.eliminated, res.publicLog.eliminated)) err(`epoch ${ep.epoch}: on-chain eliminations differ`);
    checked++;
  }
  if (chain?.purchases) {
    const last = b.epochs.length ? b.epochs[b.epochs.length - 1].epoch : -1;
    for (const [e] of bought) if (e > last) err(`purchases made in epoch ${e}, after the game ended, were never credited`);
  }
  if (stateCommitment(s, salt(s.epoch)) !== b.finalStateHash) err('final state hash mismatch');
  if (!s.ended) err('the replayed round did not end');
  else {
    const p = computePayouts(s, BigInt(b.pool), b.config);
    if (!same(p.ranking, b.ranking)) err('ranking does not follow from the replay');
    if (!same(p.amounts.map(String), b.amounts)) err('payout amounts do not follow from the replay');
    if (chain?.payouts && !same(chain.payouts, b.amounts)) err('payouts differ from the ones posted on-chain');
  }
  return { ok: errors.length === 0, epochsChecked: checked, errors };
}
