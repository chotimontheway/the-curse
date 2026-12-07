import { Rng } from './rng.ts';
import { sanitizeAction } from './sanitize.ts';
import type { GameConfig } from './config.ts';
import type {
  Action,
  ActiveEvent,
  Curse,
  EpochResult,
  EventKind,
  ItemKind,
  PlayerState,
  PrivateNote,
  PublicEpochLog,
  RoundState,
} from './types.ts';

const EVENT_DURATION: Record<EventKind, number> = {
  bloodMoon: 3,
  fog: 3,
  whirlwind: 1,
  nightMarket: 6,
  freePassage: 3,
};
const EVENT_KINDS: EventKind[] = ['bloodMoon', 'fog', 'whirlwind', 'nightMarket', 'freePassage'];

// ---------- small helpers ----------

// Every secret draw (holders, fuses, roles, cards, decoys, spawns, moves...)
// uses the public randomness mixed with Fate's round secret. The secret is
// committed on-chain before the setup block exists, so Fate cannot pick it
// after seeing the randomness, and nobody else can compute the draws until
// the secret is published in the reveal bundle.
function drawKey(secret: string, randomness: string): string {
  if (!secret) throw new Error('missing round secret');
  return `${secret}#${randomness}`;
}

export function aliveIndices(s: RoundState): number[] {
  const out: number[] = [];
  for (const p of s.players) if (p.alive) out.push(p.index);
  return out;
}

function holderMap(s: RoundState): Map<number, Curse> {
  const m = new Map<number, Curse>();
  for (const c of s.curses) m.set(c.holder, c);
  return m;
}

export function holdsCurse(s: RoundState, p: number): boolean {
  return s.curses.some((c) => c.holder === p);
}

// What a Lantern reveals: the state at the start of the current epoch.
export function lanternAnswer(s: RoundState, target: number): boolean {
  return holdsCurse(s, target);
}

export function eventActive(s: RoundState, kind: EventKind, epoch: number): boolean {
  const ev = s.event;
  return !!ev && ev.kind === kind && epoch >= ev.startEpoch && epoch <= ev.endEpoch;
}

function freshFuse(cfg: GameConfig, rng: Rng): number {
  return rng.range(cfg.fuseMinStart, cfg.fuseMaxStart);
}

// Darkness keeps at least darknessCurses curses while survivors allow, so the
// endgame does not drag on with a single curse.
function targetCurseCount(cfg: GameConfig, survivors: number, darkness: boolean): number {
  if (survivors < 2) return 0;
  const base = Math.ceil(survivors / cfg.curseDivisor);
  return Math.min(survivors - 1, darkness ? Math.max(base, cfg.darknessCurses) : base);
}

function curseCap(cfg: GameConfig, survivors: number, darkness: boolean): number {
  if (survivors < 2) return 0;
  return Math.max(targetCurseCount(cfg, survivors, darkness), Math.min(survivors - 1, Math.ceil(survivors / cfg.curseCapDivisor)));
}

function newPlayer(index: number, addr: string, cfg: GameConfig): PlayerState {
  return {
    index,
    addr,
    alive: true,
    eliminatedEpoch: null,
    passes: cfg.freePasses,
    passesBought: 0,
    lanterns: 0,
    lanternsBought: 0,
    items: { charm: 0, mirror: 0, antidote: 0 },
    bought: { charm: 0, mirror: 0 },
    charmUntil: -1,
    mirrorUntil: -1,
    shieldUntil: -1,
    hunterPoints: 0,
    ghostPoints: 0,
    role: 'none',
    absenceN: null,
    riskStreak: 0,
    cards: [],
  };
}

const shielded = (p: PlayerState, e: number) => p.shieldUntil >= e;
const warded = (p: PlayerState, e: number) => p.charmUntil >= e || shielded(p, e);

// Players a curse that arrives by chance (new curse, split, Antidote redirect)
// may land on: alive, not holding one, not warded by a Charm or an Antidote.
// 'optional' placements (splits, extra curses) never pass a ward. A 'needed'
// placement (the round's last curse, an Antidote redirect) may land on a
// charmed player when every candidate is warded, but never on a shielded one.
function landingSpots(s: RoundState, e: number, mode: 'optional' | 'needed', exclude: number[] = []): number[] {
  const held = holderMap(s);
  const open = aliveIndices(s).filter((i) => !held.has(i) && !exclude.includes(i) && !shielded(s.players[i], e));
  const free = open.filter((i) => !warded(s.players[i], e));
  return free.length > 0 || mode === 'optional' ? free : open;
}

function dealCards(s: RoundState, rng: Rng): void {
  const alive = aliveIndices(s);
  const k = Math.min(3, alive.length - 1);
  for (const p of s.players) {
    if (!p.alive || k <= 0) {
      p.cards = [];
      continue;
    }
    const others = alive.filter((i) => i !== p.index);
    p.cards = rng.sample(others, k).sort((a, b) => a - b);
  }
}

interface ListExtras {
  haunts: number[]; // haunt targets, in submission order
}

function buildRiskList(s: RoundState, cfg: GameConfig, nextEpoch: number, extras: ListExtras, seed: string): number[] | null {
  const hidden = s.darkness || eventActive(s, 'fog', nextEpoch) || (s.upcomingEvent?.kind === 'fog' && s.upcomingEvent.startEpoch === nextEpoch);
  if (hidden || s.ended) return null;
  const alive = aliveIndices(s);
  const holders = s.curses.map((c) => c.holder).filter((h) => s.players[h].alive);
  const base = Math.max(cfg.riskMultiplier * s.curses.length, Math.ceil((cfg.riskMinPct * alive.length) / 100));
  const size = Math.max(holders.length, Math.min(alive.length - 1, base));
  const listed = new Set<number>(holders);
  const rng = Rng.from(seed, s.roundId, nextEpoch, 'decoys');
  const nonHolders = alive.filter((i) => !listed.has(i));
  for (const d of rng.sample(nonHolders, size - holders.length)) listed.add(d);

  const extraRng = Rng.from(seed, s.roundId, nextEpoch, 'listExtras');
  const hauntCap = Math.floor((cfg.ghostHauntCapPct * size) / 100);
  let added = 0;
  for (const target of extraRng.shuffle(extras.haunts)) {
    if (added >= hauntCap) break;
    if (!s.players[target]?.alive || listed.has(target)) continue;
    listed.add(target);
    added++;
  }
  return [...listed].sort((a, b) => a - b);
}

function publishList(s: RoundState, list: number[] | null): void {
  s.riskList = list;
  s.riskHistory[s.epoch] = list;
  if (list === null) return;
  const set = new Set(list);
  for (const p of s.players) p.riskStreak = p.alive && set.has(p.index) ? p.riskStreak + 1 : 0;
}

// ---------- round creation ----------

export function createRound(roundId: string, addrs: string[], seed: string, cfg: GameConfig, secret: string): RoundState {
  if (addrs.length < 2) throw new Error('need at least 2 players');
  if (new Set(addrs).size !== addrs.length) throw new Error('duplicate player address');
  const s: RoundState = {
    version: 1,
    roundId,
    epoch: 0,
    ended: false,
    startPlayers: addrs.length,
    players: addrs.map((a, i) => newPlayer(i, a, cfg)),
    curses: [],
    nextCurseId: 0,
    riskList: null,
    riskHistory: [],
    darkness: false,
    event: null,
    upcomingEvent: null,
    nextEventEpoch: Number.MAX_SAFE_INTEGER,
    eliminationOrder: [],
    winner: null,
    carrierBonusPaid: false,
  };
  const key = drawKey(secret, seed);
  const rng = Rng.from(key, roundId, 'setup');

  if (cfg.rolesEnabled) {
    const nSeer = Math.floor((addrs.length * cfg.seerPct) / 100);
    const nCarrier = Math.floor((addrs.length * cfg.carrierPct) / 100);
    const picked = rng.sample(s.players.map((p) => p.index), nSeer + nCarrier);
    picked.forEach((idx, i) => {
      s.players[idx].role = i < nSeer ? 'seer' : 'carrier';
    });
  }

  const n = targetCurseCount(cfg, addrs.length, false);
  for (const holder of rng.sample(s.players.map((p) => p.index), n)) {
    s.curses.push({ id: s.nextCurseId++, holder, fuse: freshFuse(cfg, rng), lastMoveEpoch: -10, unmovedEpochs: 0 });
  }
  if (cfg.eventsEnabled) {
    s.nextEventEpoch = cfg.eventEveryEpochs + rng.range(-cfg.eventJitterEpochs, cfg.eventJitterEpochs);
  }
  dealCards(s, Rng.from(key, roundId, 0, 'cards'));
  publishList(s, buildRiskList(s, cfg, 0, { haunts: [] }, key));
  return s;
}

// ---------- epoch resolution ----------

export interface NextOptions {
  secret: string; // Fate's round secret, mixed into every draw
  mutate?: boolean; // simulator speed-up: modify the given state in place
}

export function nextState(
  prev: RoundState,
  actions: readonly Action[],
  randomness: string,
  cfg: GameConfig,
  opts: NextOptions,
): EpochResult {
  if (prev.ended) throw new Error('round already ended');
  const s: RoundState = opts.mutate ? prev : structuredClone(prev);
  const e = s.epoch;
  const R = drawKey(opts.secret, randomness);
  const notes: Record<number, PrivateNote[]> = {};
  const note = (p: number, n: PrivateNote) => {
    (notes[p] ??= []).push(n);
  };
  const reject = (a: Action, reason: string) => note(a.p, { t: 'rejected', action: a.t, reason });
  const player = (i: number): PlayerState | undefined => (Number.isInteger(i) ? s.players[i] : undefined);

  // Snapshot of holders at the start of the epoch: Lanterns, Accusations and
  // Predictions are all judged against this, which is what the player saw.
  const startHolders = new Set(s.curses.map((c) => c.holder));

  // Malformed actions are dropped here, identically everywhere the engine runs.
  const clean = actions.map((a) => sanitizeAction(a, s.players.length)).filter((a): a is Action => a !== null);
  const byType = <T extends Action['t']>(t: T) => clean.filter((a): a is Extract<Action, { t: T }> => a.t === t);

  // 1. Credits from on-chain purchases, in arrival order.
  for (const a of byType('credit')) {
    const p = player(a.p);
    if (!p) continue;
    if (a.kind === 'pass') {
      p.passes += a.qty;
      p.passesBought += a.qty;
    } else if (a.kind === 'lantern') {
      p.lanterns += a.qty;
      p.lanternsBought += a.qty;
    } else {
      p.items[a.kind] += a.qty;
      if (a.kind === 'charm' || a.kind === 'mirror') p.bought[a.kind] += a.qty;
    }
    note(a.p, { t: 'passesChanged', delta: a.kind === 'pass' ? a.qty : 0, reason: 'credit' });
  }

  // 2. Absence orders (last one wins).
  for (const a of byType('setAbsence')) {
    const p = player(a.p);
    if (!p) continue;
    p.absenceN = a.n;
  }

  // 3. Items, one use of each kind per player per epoch.
  const usedItem = new Set<string>();
  const cured: number[] = [];
  for (const a of byType('useItem')) {
    const p = player(a.p);
    const key = `${a.p}:${a.item}`;
    if (!p || !p.alive) { reject(a, 'not alive'); continue; }
    if (usedItem.has(key)) { reject(a, 'already used this epoch'); continue; }
    if (!Object.hasOwn(p.items, a.item) || p.items[a.item as ItemKind] < 1) { reject(a, 'no such item'); continue; }
    usedItem.add(key);
    p.items[a.item] -= 1;
    if (a.item === 'charm') p.charmUntil = e + cfg.charmEpochs - 1;
    else if (a.item === 'mirror') p.mirrorUntil = e + cfg.mirrorEpochs - 1;
    else if (a.item === 'antidote') {
      cured.push(a.p);
      // Nothing lands on the drinker for the rest of this epoch and the whole
      // next one, passes included.
      p.shieldUntil = e + 1;
    }
  }
  // The Antidote lifts the curse off the drinker and it finds a new victim at
  // random, fuse unchanged. The number of curses never changes, so the public
  // counter cannot tell anyone whether the (publicly known) winner held one.
  // Only the drinker learns whether there was a curse to lift.
  const cureRng = Rng.from(R, s.roundId, e, 'antidote');
  for (const pi of cured) {
    const c = s.curses.find((x) => x.holder === pi);
    note(pi, { t: 'antidoteUsed', held: !!c });
    if (!c) continue;
    const spots = landingSpots(s, e, 'needed', [pi]);
    if (spots.length === 0) {
      s.curses = s.curses.filter((x) => x !== c);
      continue;
    }
    c.holder = cureRng.pick(spots);
    c.lastMoveEpoch = e;
    c.unmovedEpochs = 0;
  }

  // 4. Lanterns: answered against the start-of-epoch snapshot.
  for (const a of byType('lantern')) {
    const p = player(a.p);
    const target = player(a.target);
    if (!p || !p.alive) { reject(a, 'not alive'); continue; }
    if (!target || !target.alive) { reject(a, 'bad target'); continue; }
    if (p.lanterns < 1) { reject(a, 'no lantern'); continue; }
    p.lanterns -= 1;
    note(a.p, { t: 'lantern', target: a.target, holds: startHolders.has(a.target) });
  }

  // 5. Accusations, one per player per epoch, resolved in random order.
  const accusers = new Set<number>();
  const accusations = byType('accuse').filter((a) => {
    if (accusers.has(a.p)) { reject(a, 'one accusation per epoch'); return false; }
    accusers.add(a.p);
    return true;
  });
  let accusationCount = 0;
  for (const a of Rng.from(R, s.roundId, e, 'accuse').shuffle(accusations)) {
    const p = player(a.p);
    const target = player(a.target);
    if (!p || !p.alive) { reject(a, 'not alive'); continue; }
    if (!target || !target.alive || a.target === a.p) { reject(a, 'bad target'); continue; }
    if (p.passes < 1) { reject(a, 'need at least 1 pass to accuse'); continue; }
    accusationCount++;
    const correct = startHolders.has(a.target);
    if (correct) {
      if (target.passes > 0) {
        target.passes -= 1;
        note(a.target, { t: 'passesChanged', delta: -1, reason: 'accused' });
      }
      p.passes += 1;
      p.hunterPoints += 1;
    } else {
      // A wrong accusation burns the stake: nobody receives it, so a player
      // cannot move passes between seats they control.
      p.passes -= 1;
    }
    note(a.p, { t: 'accusation', target: a.target, correct });
  }

  // 6. Ghost actions.
  const haunts: number[] = [];
  const hauntedBy = new Set<number>();
  const predictedBy = new Set<number>();
  for (const a of byType('haunt')) {
    const p = player(a.p);
    if (!p || p.alive) { reject(a, 'only ghosts can haunt'); continue; }
    if (hauntedBy.has(a.p)) { reject(a, 'one haunt per epoch'); continue; }
    if (!player(a.target)?.alive) { reject(a, 'bad target'); continue; }
    hauntedBy.add(a.p);
    haunts.push(a.target);
  }
  for (const a of byType('predict')) {
    const p = player(a.p);
    if (!p || p.alive) { reject(a, 'only ghosts can predict'); continue; }
    if (predictedBy.has(a.p)) { reject(a, 'one prediction per epoch'); continue; }
    if (!player(a.target)?.alive) { reject(a, 'bad target'); continue; }
    predictedBy.add(a.p);
    const correct = startHolders.has(a.target);
    if (correct) p.ghostPoints += 1;
    note(a.p, { t: 'prediction', target: a.target, correct });
  }

  // 7. Passes. The last pass action of a player wins (players may change their
  // mind during the epoch). Absence orders fill in for players who did not pass.
  const passOf = new Map<number, number>();
  for (const a of byType('pass')) passOf.set(a.p, a.target);
  const autoRng = Rng.from(R, s.roundId, e, 'absence');
  for (const p of s.players) {
    if (!p.alive || passOf.has(p.index) || p.absenceN === null) continue;
    // While the list is hidden (Darkness, Fog) nobody can see a streak, so a
    // standing order passes every epoch.
    const triggered = s.riskList === null || p.riskStreak >= p.absenceN;
    if (triggered && p.cards.length > 0) passOf.set(p.index, autoRng.pick(p.cards));
  }
  const freePassage = eventActive(s, 'freePassage', e);
  const moveRng = Rng.from(R, s.roundId, e, 'moves');
  let passesUsed = 0;
  const passOrder = Rng.from(R, s.roundId, e, 'passOrder').shuffle([...passOf.keys()].sort((a, b) => a - b));
  for (const pi of passOrder) {
    const p = s.players[pi];
    const target = passOf.get(pi)!;
    const fake: Action = { t: 'pass', p: pi, target };
    if (!p.alive) { reject(fake, 'not alive'); continue; }
    if (!p.cards.includes(target)) { reject(fake, 'target is not one of your cards'); continue; }
    if (!freePassage) {
      if (p.passes < 1) { reject(fake, 'no passes left'); continue; }
      p.passes -= 1;
    }
    passesUsed++;
    const curse = s.curses.find((c) => c.holder === pi);
    if (!curse || e <= curse.lastMoveEpoch + cfg.incubationEpochs) continue; // nothing to move, or incubating
    const order = [target, ...moveRng.shuffle(p.cards.filter((c) => c !== target))];
    moveCurse(s, cfg, curse, pi, order, moveRng, e, note);
  }

  // 8. Whirlwind: every curse jumps once.
  if (s.event?.kind === 'whirlwind' && s.event.startEpoch === e) {
    const rng = Rng.from(R, s.roundId, e, 'whirlwind');
    for (const c of [...s.curses].sort((a, b) => a.id - b.id)) {
      const held = holderMap(s);
      const options = aliveIndices(s).filter((i) => i !== c.holder && !held.has(i) && !warded(s.players[i], e));
      if (options.length === 0) continue;
      c.holder = rng.pick(options);
      c.lastMoveEpoch = e;
      c.unmovedEpochs = 0;
    }
  }

  // 9. Fuses tick, curses explode.
  let num = 1;
  let den = 1;
  if (s.darkness) { num *= cfg.darknessFuseNum; den *= cfg.darknessFuseDen; }
  if (eventActive(s, 'bloodMoon', e)) num *= 2;
  if (e >= cfg.hardCapEpochs) num *= 3;
  const tick = Math.floor((cfg.epochSeconds * num) / den);
  for (const c of s.curses) c.fuse -= tick;
  const exploding = s.curses.filter((c) => c.fuse <= 0).sort((a, b) => a.id - b.id);
  s.curses = s.curses.filter((c) => c.fuse > 0);
  const eliminated: number[] = [];
  for (const c of Rng.from(R, s.roundId, e, 'explode').shuffle(exploding)) {
    const h = s.players[c.holder];
    if (!h.alive) continue;
    if (h.role === 'carrier') {
      // The curse burns out on a carrier, once. After that they are a villager.
      h.role = 'none';
      note(h.index, { t: 'carrierSaved' });
      continue;
    }
    if (aliveIndices(s).length <= 1) continue; // never eliminate the last player
    h.alive = false;
    h.eliminatedEpoch = e;
    h.cards = [];
    s.eliminationOrder.push(h.index);
    eliminated.push(h.index);
  }
  // A curse whose holder died some other way disappears with them.
  s.curses = s.curses.filter((c) => s.players[c.holder].alive);

  // 10. Unmoved curses split.
  const survivors = aliveIndices(s).length;
  const darkNow = s.darkness || (!s.ended && survivors <= cfg.darknessAt);
  const splitRng = Rng.from(R, s.roundId, e, 'split');
  for (const c of [...s.curses].sort((a, b) => a.id - b.id)) {
    c.unmovedEpochs = c.lastMoveEpoch === e ? 0 : c.unmovedEpochs + 1;
    if (c.unmovedEpochs < cfg.splitAfterEpochs) continue;
    c.unmovedEpochs = 0;
    if (s.curses.length >= curseCap(cfg, survivors, darkNow)) continue;
    const options = landingSpots(s, e, 'optional');
    if (options.length === 0) continue;
    s.curses.push({ id: s.nextCurseId++, holder: splitRng.pick(options), fuse: freshFuse(cfg, splitRng), lastMoveEpoch: e, unmovedEpochs: 0 });
  }

  // 11. Respawn after explosions (or if no curse is left at all), and top up
  // to the Darkness minimum once Darkness has fallen.
  const target = targetCurseCount(cfg, survivors, darkNow);
  if (eliminated.length > 0 || exploding.length > 0 || s.curses.length === 0 || (darkNow && s.curses.length < target)) {
    const rng = Rng.from(R, s.roundId, e, 'spawn');
    while (s.curses.length < target) {
      // Wards hold unless the round would be left with no curse at all.
      const options = landingSpots(s, e, s.curses.length === 0 ? 'needed' : 'optional');
      if (options.length === 0) break;
      s.curses.push({ id: s.nextCurseId++, holder: rng.pick(options), fuse: freshFuse(cfg, rng), lastMoveEpoch: e, unmovedEpochs: 0 });
    }
  }

  // 12. Roles.
  if (cfg.rolesEnabled) {
    if (!s.carrierBonusPaid && survivors * 100 < s.startPlayers * cfg.carrierBonusSurvivorPct) {
      s.carrierBonusPaid = true;
      for (const p of s.players) if (p.alive && p.role === 'carrier') p.hunterPoints += cfg.carrierBonusPoints;
    }
    if ((e + 1) % cfg.seerLanternEveryEpochs === 0) {
      for (const p of s.players) {
        if (p.alive && p.role === 'seer') {
          p.lanterns += 1;
          note(p.index, { t: 'passesChanged', delta: 0, reason: 'seer' });
        }
      }
    }
  }

  // 13. End of round.
  if (survivors <= 1) {
    s.ended = true;
    s.winner = aliveIndices(s)[0] ?? s.eliminationOrder[s.eliminationOrder.length - 1] ?? null;
    s.curses = [];
  }

  // 14. Darkness.
  if (!s.ended && !s.darkness && survivors <= cfg.darknessAt) {
    s.darkness = true;
    for (const p of s.players) {
      if (!p.alive) continue;
      p.passes += 1;
      note(p.index, { t: 'passesChanged', delta: 1, reason: 'darkness' });
    }
  }

  // 15. Events: activate the announced one, expire the old one, announce the next.
  const next = e + 1;
  if (s.event && s.event.endEpoch < next) s.event = null;
  if (s.upcomingEvent && s.upcomingEvent.startEpoch === next) {
    s.event = s.upcomingEvent;
    s.upcomingEvent = null;
  }
  if (cfg.eventsEnabled && !s.ended && !s.upcomingEvent && next + 1 >= s.nextEventEpoch) {
    const rng = Rng.from(R, s.roundId, e, 'event');
    const kinds = s.darkness ? EVENT_KINDS.filter((k) => k !== 'fog') : EVENT_KINDS;
    const kind = rng.pick(kinds);
    const start = next + 1;
    const ev: ActiveEvent = { kind, startEpoch: start, endEpoch: start + EVENT_DURATION[kind] - 1 };
    s.upcomingEvent = ev;
    s.nextEventEpoch = start + cfg.eventEveryEpochs + rng.range(-cfg.eventJitterEpochs, cfg.eventJitterEpochs);
  }

  // 16. Open the next epoch: deal cards and publish the At Risk list.
  s.epoch = next;
  if (s.ended) {
    for (const p of s.players) p.cards = [];
    s.riskList = null;
    s.riskHistory[next] = null;
  } else {
    dealCards(s, Rng.from(R, s.roundId, next, 'cards'));
    const list = buildRiskList(s, cfg, next, { haunts }, R);
    publishList(s, list);
  }

  const publicLog: PublicEpochLog = {
    epoch: e,
    eliminated,
    explosions: eliminated.length,
    cursesActive: s.curses.length,
    survivors,
    passesUsed,
    accusations: accusationCount,
    event: s.event,
    upcomingEvent: s.upcomingEvent,
    darkness: s.darkness,
    nextRiskList: s.riskList,
    ended: s.ended,
    winner: s.winner,
  };
  return { state: s, publicLog, privateNotes: notes };
}

function moveCurse(
  s: RoundState,
  cfg: GameConfig,
  curse: Curse,
  from: number,
  preferred: number[],
  rng: Rng,
  e: number,
  note: (p: number, n: PrivateNote) => void,
): void {
  const held = holderMap(s);
  // A Charm does not stop a pass. An Antidote shield does.
  const eligible = (i: number) => {
    const p = s.players[i];
    return !!p && p.alive && i !== from && !held.has(i) && !shielded(p, e);
  };
  let target = preferred.find(eligible);
  if (target === undefined) {
    const others = aliveIndices(s).filter(eligible);
    if (others.length === 0) return; // nowhere to go: the curse stays
    target = rng.pick(others);
  }
  curse.lastMoveEpoch = e;
  curse.unmovedEpochs = 0;
  const t = s.players[target];
  if (t.mirrorUntil >= e) {
    t.mirrorUntil = -1;
    note(target, { t: 'mirrorUsed', from });
    return; // bounced back: the passer keeps it, and a bounce is not a pass, so the fuse stays
  }
  // Each time a curse is passed on, its fuse shrinks.
  curse.fuse = Math.max(cfg.fuseFloor, Math.floor((curse.fuse * (100 - cfg.fuseShrinkPct)) / 100));
  curse.holder = target;
}
