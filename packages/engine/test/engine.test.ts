import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Rng,
  createRound,
  nextState,
  withConfig,
  computePayouts,
  publicView,
  privateView,
  stateCommitment,
  epochSalt,
  aliveIndices,
  holdsCurse,
  lanternAnswer,
  canonicalJson,
} from '../src/index.ts';
import type { Action, RoundState } from '../src/index.ts';

const cfg = withConfig({ eventsEnabled: false });
const addrs = (n: number) => Array.from({ length: n }, (_, i) => `0x${(i + 1).toString(16)}`);
const R = (e: number) => `0xrand${e}`;
const SECRET = '0xroundsecret';
const O = { secret: SECRET };

function fresh(n = 60, overrides = {}): RoundState {
  return createRound('r1', addrs(n), '0xseed', withConfig({ eventsEnabled: false, ...overrides }), SECRET);
}

// Put exactly one curse on `holder`, movable now.
function oneCurse(s: RoundState, holder: number, fuse = 100000): void {
  s.curses = [{ id: 999, holder, fuse, lastMoveEpoch: -10, unmovedEpochs: 0 }];
}

test('rng is deterministic and roughly uniform', () => {
  const a = Rng.from('x', 1);
  const b = Rng.from('x', 1);
  for (let i = 0; i < 100; i++) assert.equal(a.nextU32(), b.nextU32());
  const r = Rng.from('y');
  const counts = [0, 0, 0, 0, 0];
  for (let i = 0; i < 50000; i++) counts[r.int(5)]++;
  for (const c of counts) assert.ok(c > 9500 && c < 10500, `bucket ${c}`);
  const sample = Rng.from('z').sample([1, 2, 3, 4, 5, 6], 3);
  assert.equal(new Set(sample).size, 3);
});

test('createRound: curses, risk list and cards', () => {
  const s = fresh(100);
  assert.equal(s.curses.length, 7);
  assert.ok(s.riskList);
  const list = s.riskList!;
  assert.deepEqual(list, [...list].sort((a, b) => a - b), 'list must be sorted so order leaks nothing');
  for (const c of s.curses) assert.ok(list.includes(c.holder), 'every holder is listed');
  assert.equal(list.length, Math.max(3 * 7, 20));
  for (const p of s.players) {
    assert.equal(p.cards.length, 3);
    assert.ok(!p.cards.includes(p.index));
  }
});

test('determinism: same inputs give identical states, clone and mutate agree', () => {
  const run = (mutate: boolean) => {
    let s = fresh(50);
    for (let e = 0; e < 40 && !s.ended; e++) {
      const actions: Action[] = s.players.filter((p) => p.alive && p.index % 3 === 0 && p.cards.length).map((p) => ({ t: 'pass', p: p.index, target: p.cards[0] }));
      s = nextState(s, actions, R(e), cfg, { ...O, mutate }).state;
    }
    return canonicalJson(s);
  };
  assert.equal(run(false), run(true));
  assert.equal(run(false), run(false));
});

test('nextState does not modify the previous state by default', () => {
  const s = fresh(50);
  const before = canonicalJson(s);
  nextState(s, [{ t: 'pass', p: 0, target: s.players[0].cards[0] }], R(0), cfg, O);
  assert.equal(canonicalJson(s), before);
});

test('blind pass: holder moves the curse, non-holder only spends a pass', () => {
  const s = fresh(60);
  oneCurse(s, 0);
  const target = s.players[0].cards[0];
  const out = nextState(s, [
    { t: 'pass', p: 0, target },
    { t: 'pass', p: 5, target: s.players[5].cards[0] },
  ], R(0), cfg, O).state;
  assert.equal(out.players[0].passes, cfg.freePasses - 1);
  assert.equal(out.players[5].passes, cfg.freePasses - 1);
  assert.ok(!holdsCurse(out, 0));
  assert.ok(holdsCurse(out, target), 'curse goes to the chosen card');
  const curse = out.curses.find((c) => c.id === 999)!;
  assert.equal(curse.fuse, Math.floor((100000 * 85) / 100) - cfg.epochSeconds);
});

test('incubation: a curse that just moved cannot move next epoch', () => {
  const cfg = withConfig({ eventsEnabled: false, incubationEpochs: 1 });
  let s = fresh(60, { incubationEpochs: 1 });
  oneCurse(s, 0);
  const t1 = s.players[0].cards[0];
  s = nextState(s, [{ t: 'pass', p: 0, target: t1 }], R(0), cfg, O).state;
  assert.ok(holdsCurse(s, t1));
  s = nextState(s, [{ t: 'pass', p: t1, target: s.players[t1].cards[0] }], R(1), cfg, O).state;
  assert.ok(holdsCurse(s, t1), 'still incubating, pass is wasted');
  assert.equal(s.players[t1].passes, cfg.freePasses - 1);
  s = nextState(s, [{ t: 'pass', p: t1, target: s.players[t1].cards[0] }], R(2), cfg, O).state;
  assert.ok(!holdsCurse(s, t1), 'free to move after incubation');
});

test('a charm does not stop a pass, a mirror bounces it back and names the sender', () => {
  const s = fresh(60);
  oneCurse(s, 0);
  const [a] = s.players[0].cards;
  s.players[a].items.charm = 1;
  const out = nextState(s, [
    { t: 'useItem', p: a, item: 'charm' },
    { t: 'pass', p: 0, target: a },
  ], R(0), cfg, O).state;
  assert.ok(holdsCurse(out, a), 'a pass reaches a charmed player');
  assert.equal(out.players[a].charmUntil, cfg.charmEpochs - 1, 'the charm wards for charmEpochs');

  const s2 = fresh(60);
  oneCurse(s2, 0);
  const m = s2.players[0].cards[0];
  s2.players[m].items.mirror = 1;
  const r1 = nextState(s2, [{ t: 'useItem', p: m, item: 'mirror' }], R(0), cfg, O).state;
  r1.curses[0].lastMoveEpoch = -10;
  r1.players[0].cards = [m, ...r1.players[0].cards.filter((x) => x !== m)].slice(0, 3);
  const r2 = nextState(r1, [{ t: 'pass', p: 0, target: m }], R(1), cfg, O);
  assert.ok(holdsCurse(r2.state, 0), 'mirror bounced the curse back');
  assert.deepEqual(r2.privateNotes[m].find((n) => n.t === 'mirrorUsed'), { t: 'mirrorUsed', from: 0 });
  assert.equal(r1.players[m].mirrorUntil, cfg.mirrorEpochs - 1, 'the mirror is armed for mirrorEpochs');
});

test('a right accusation takes a pass, a wrong one burns the stake', () => {
  const s = fresh(60);
  oneCurse(s, 7);
  const out = nextState(s, [
    { t: 'accuse', p: 1, target: 7 },
    { t: 'accuse', p: 2, target: 8 },
  ], R(0), cfg, O);
  const st = out.state;
  assert.equal(st.players[1].passes, cfg.freePasses + 1);
  assert.equal(st.players[1].hunterPoints, 1);
  assert.equal(st.players[2].passes, cfg.freePasses - 1);
  assert.equal(st.players[8].passes, cfg.freePasses, 'the wrongly accused gains nothing');
  assert.equal(out.privateNotes[8], undefined, 'and is not told');
  // player 7 was accused correctly by player 1
  assert.equal(st.players[7].passes, cfg.freePasses - 1);
  assert.deepEqual(out.privateNotes[1].find((n) => n.t === 'accusation'), { t: 'accusation', target: 7, correct: true });
});

test('lantern answers from the start-of-epoch snapshot', () => {
  const s = fresh(60);
  oneCurse(s, 4);
  s.players[9].lanterns = 2;
  assert.equal(lanternAnswer(s, 4), true);
  const out = nextState(s, [
    { t: 'lantern', p: 9, target: 4 },
    { t: 'lantern', p: 9, target: 5 },
  ], R(0), cfg, O);
  assert.deepEqual(out.privateNotes[9], [
    { t: 'lantern', target: 4, holds: true },
    { t: 'lantern', target: 5, holds: false },
  ]);
  assert.equal(out.state.players[9].lanterns, 0);
});

test('antidote lifts the curse off the drinker without changing the curse count', () => {
  const s = fresh(20);
  oneCurse(s, 3);
  s.players[3].items.antidote = 1;
  const out = nextState(s, [{ t: 'useItem', p: 3, item: 'antidote' }], R(0), cfg, O);
  const c = out.state.curses.find((x) => x.id === 999)!;
  assert.ok(c, 'the same curse lives on');
  assert.notEqual(c.holder, 3, 'the drinker is free');
  assert.equal(c.fuse, 100000 - cfg.epochSeconds, 'fuse unchanged by the cure');
  assert.equal(out.publicLog.cursesActive, 1, 'the public counter does not move');
  assert.equal(out.state.players[3].items.antidote, 0);
  assert.deepEqual(out.privateNotes[3], [{ t: 'antidoteUsed', held: true }]);

  const clean = fresh(20);
  oneCurse(clean, 5);
  clean.players[3].items.antidote = 1;
  const r = nextState(clean, [{ t: 'useItem', p: 3, item: 'antidote' }], R(0), cfg, O);
  assert.deepEqual(r.privateNotes[3], [{ t: 'antidoteUsed', held: false }], 'a clean drinker learns it');
});

test('the antidote shields the drinker for the rest of that epoch and the next one', () => {
  const s = fresh(20);
  oneCurse(s, 0);
  const [a, b, c] = s.players[0].cards;
  s.players[a].items.antidote = 1;
  const out = nextState(s, [
    { t: 'useItem', p: a, item: 'antidote' },
    { t: 'pass', p: 0, target: a },
  ], R(0), cfg, O).state;
  assert.ok(!holdsCurse(out, a), 'a shielded player cannot receive a pass');
  assert.ok(holdsCurse(out, b) || holdsCurse(out, c), 'the pass falls to another card');
  assert.equal(privateView(out, a).shieldActive, true, 'the shield covers the next open epoch');
  const later = nextState(out, [], R(1), cfg, O).state;
  assert.equal(privateView(later, a).shieldActive, false, 'and then ends');
});

test('wards hold when every open spot is warded, and a shield is never passed', () => {
  // Darkness top-up: both clean players are charmed, so no extra curse lands.
  const dc = withConfig({ eventsEnabled: false, darknessAt: 3 });
  const s = createRound('w', ['0x1', '0x2', '0x3'], '0xseed', dc, 'sec');
  s.curses = [{ id: 0, holder: 0, fuse: 99999, lastMoveEpoch: 0, unmovedEpochs: 0 }];
  s.nextCurseId = 1;
  s.players[1].charmUntil = 5;
  s.players[2].charmUntil = 5;
  const out = nextState(s, [], R(0), dc, O).state;
  assert.ok(out.darkness, 'darkness fell');
  assert.deepEqual(out.curses.map((c) => c.holder), [0], 'charmed players get no top-up curse');

  // The round's last curse explodes: it may land on a charmed player, never a shielded one.
  for (let k = 0; k < 10; k++) {
    const t = createRound('w2', ['0x1', '0x2', '0x3', '0x4'], '0xseed', dc, 'sec');
    t.curses = [{ id: 0, holder: 0, fuse: 1, lastMoveEpoch: 0, unmovedEpochs: 0 }];
    t.nextCurseId = 1;
    t.players[1].charmUntil = 5;
    t.players[2].charmUntil = 5;
    t.players[3].shieldUntil = 5;
    const o = nextState(t, [], R(k), dc, O).state;
    assert.ok(o.curses.length >= 1, 'a curse stays in play');
    assert.ok(!o.curses.some((c) => c.holder === 3), 'never on the shielded player');
  }
});

test('a charm wards against Whirlwind and against splits', () => {
  const s = fresh(20);
  oneCurse(s, 0);
  for (const p of s.players) if (p.index > 1) p.charmUntil = 5;
  s.event = { kind: 'whirlwind', startEpoch: 0, endEpoch: 0 };
  const out = nextState(s, [], R(0), cfg, O).state;
  assert.ok(holdsCurse(out, 1), 'the only unwarded player catches the whirlwind curse');

  const sp = fresh(20, { splitAfterEpochs: 1, curseCapDivisor: 1 });
  oneCurse(sp, 0);
  for (const p of sp.players) if (p.index > 1) p.charmUntil = 5;
  const o2 = nextState(sp, [], R(1), withConfig({ eventsEnabled: false, splitAfterEpochs: 1, curseCapDivisor: 1 }), O).state;
  assert.equal(o2.curses.length, 2, 'the unmoved curse split');
  assert.ok(holdsCurse(o2, 1), 'the twin lands on the unwarded player');
});

test('explosion eliminates the holder and keeps a winner at the end', () => {
  const s = fresh(20);
  oneCurse(s, 3, 1);
  const out = nextState(s, [], R(0), cfg, O);
  assert.deepEqual(out.publicLog.eliminated, [3]);
  assert.equal(out.state.players[3].alive, false);
  assert.ok(!out.state.riskList?.includes(3));
});

test('darkness hides the list and gives one pass', () => {
  const s = fresh(12);
  oneCurse(s, 0, 1);
  s.players[1].alive = false;
  const out = nextState(s, [], R(0), cfg, O).state;
  assert.equal(aliveIndices(out).length, 10);
  assert.equal(out.darkness, true);
  assert.equal(out.riskList, null);
  assert.equal(out.players[2].passes, cfg.freePasses + 1);
  assert.equal(out.curses.length, 2, 'Darkness keeps two curses');
});

test('ghosts haunt and predict, living players cannot', () => {
  const s = fresh(60);
  oneCurse(s, 10);
  s.players[0].alive = false;
  const out = nextState(s, [
    { t: 'predict', p: 0, target: 10 },
    { t: 'haunt', p: 0, target: 20 },
    { t: 'haunt', p: 1, target: 21 },
  ], R(0), cfg, O);
  assert.equal(out.state.players[0].ghostPoints, 1);
  assert.ok(out.privateNotes[1].some((n) => n.t === 'rejected'));
  assert.ok(out.state.riskList!.includes(20));
});

test('absence order passes for a listed sleeper', () => {
  const s = fresh(60);
  const listed = s.riskList![0];
  s.players[listed].absenceN = 1;
  const out = nextState(s, [], R(0), cfg, O).state;
  assert.equal(out.players[listed].passes, cfg.freePasses - 1);
});

test('full random rounds always end with one winner and payouts sum to the pool', () => {
  const pool = 1234567890123456789n;
  for (let seed = 0; seed < 5; seed++) {
    let s = createRound(`r${seed}`, addrs(80), `0xs${seed}`, withConfig(), SECRET);
    let e = 0;
    while (!s.ended) {
      const rng = Rng.from('bots', seed, e);
      const actions: Action[] = [];
      for (const p of s.players) {
        if (p.alive && s.riskList?.includes(p.index) && p.passes > 0 && rng.int(2) === 0) actions.push({ t: 'pass', p: p.index, target: p.cards[0] });
        if (!p.alive && rng.int(3) === 0) actions.push({ t: 'predict', p: p.index, target: rng.pick(aliveIndices(s)) });
      }
      s = nextState(s, actions, R(e), withConfig(), { ...O, mutate: true }).state;
      e++;
      assert.ok(e < 2000, 'round must terminate');
    }
    assert.equal(aliveIndices(s).length, 1);
    assert.equal(s.winner, aliveIndices(s)[0]);
    const out = computePayouts(s, pool, withConfig());
    const sum = out.amounts.reduce((a, b) => a + b, 0n) + out.treasury;
    assert.equal(sum, pool);
    assert.ok(out.amounts[s.winner!] >= (pool * 35n) / 100n);
  }
});

test('public view leaks no secrets, private view never says "you hold a curse"', () => {
  const s = fresh(40);
  const pub = canonicalJson(publicView(s));
  for (const word of ['fuse', 'holder', 'passes', 'cards', 'items', 'role', 'curses"']) assert.ok(!pub.includes(word), `public view leaks ${word}`);
  const priv = canonicalJson(privateView(s, 0));
  for (const word of ['fuse', 'holder', 'curse']) assert.ok(!priv.includes(word), `private view leaks ${word}`);
});

test('state commitment changes with salt and state', () => {
  const s = fresh(30);
  const salt = epochSalt('secret', 'r1', 0);
  const a = stateCommitment(s, salt);
  assert.match(a, /^0x[0-9a-f]{62}$/);
  assert.notEqual(a, stateCommitment(s, epochSalt('secret', 'r1', 1)));
  const s2 = structuredClone(s);
  s2.curses[0].fuse -= 1;
  assert.notEqual(a, stateCommitment(s2, salt));
});

import { verifyBundle, actionsCommitment, bundleHash } from '../src/index.ts';
import type { RevealBundle } from '../src/index.ts';

function playBundle(): RevealBundle {
  const conf = withConfig({ minPlayers: 2 });
  const players = addrs(30);
  const secret = '0xsecret';
  let s = createRound('rv', players, '0xseedv', conf, secret);
  const initialStateHash = stateCommitment(s, epochSalt(secret, 'rv', 0));
  const epochs: RevealBundle['epochs'] = [];
  while (!s.ended) {
    const rng = Rng.from('v', s.epoch);
    const actions: Action[] = s.players.filter((p) => p.alive && s.riskList?.includes(p.index) && rng.int(2) === 0).map((p) => ({ t: 'pass', p: p.index, target: p.cards[0] }));
    const before = stateCommitment(s, epochSalt(secret, 'rv', s.epoch));
    const res = nextState(s, actions, `0xr${s.epoch}`, conf, { secret });
    epochs.push({ epoch: s.epoch, actions, actionsHash: actionsCommitment('rv', s.epoch, actions), randomness: `0xr${s.epoch}`, stateHashBefore: before, riskListAfter: res.state.riskList, eliminated: res.publicLog.eliminated });
    s = res.state;
  }
  const pool = 1000n * 10n ** 18n;
  const p = computePayouts(s, pool, conf);
  return { version: 2, roundId: 'rv', chainId: 'LOCAL', config: conf, players, seed: '0xseedv', roundSecret: secret, initialStateHash, epochs, finalStateHash: stateCommitment(s, epochSalt(secret, 'rv', s.epoch)), pool: pool.toString(), ranking: p.ranking, amounts: p.amounts.map(String), treasury: p.treasury.toString() };
}

test('verifier accepts an honest bundle and catches tampering', () => {
  const b = playBundle();
  const ok = verifyBundle(b);
  assert.equal(ok.ok, true, ok.errors.join('; '));
  assert.ok(ok.epochsChecked > 10);
  assert.match(bundleHash(b), /^0x[0-9a-f]{62}$/);

  const forged = structuredClone(b);
  forged.epochs[3].randomness = '0xforged';
  assert.equal(verifyBundle(forged).ok, false, 'changed randomness must be caught');

  const dropped = structuredClone(b);
  const ep = dropped.epochs.find((x) => x.actions.length > 0)!;
  ep.actions.pop();
  const rep = verifyBundle(dropped);
  assert.equal(rep.ok, false, 'a dropped action must be caught');

  const greedy = structuredClone(b);
  greedy.amounts[greedy.ranking[1]] = greedy.amounts[greedy.ranking[0]];
  assert.equal(verifyBundle(greedy).ok, false, 'changed payouts must be caught');
});

test('secret draws: the public seed alone does not give holders, cards or decoys', () => {
  const a = createRound('rs', addrs(100), '0xseed', cfg, '0xsecretA');
  const b = createRound('rs', addrs(100), '0xseed', cfg, '0xsecretB');
  assert.notDeepEqual(a.curses.map((c) => c.holder), b.curses.map((c) => c.holder));
  assert.notDeepEqual(a.players.map((p) => p.cards), b.players.map((p) => p.cards));
  assert.notDeepEqual(a.riskList, b.riskList);
  const a1 = nextState(a, [], R(0), cfg, { secret: '0xsecretA' }).state;
  const b1 = nextState(structuredClone(a), [], R(0), cfg, { secret: '0xsecretB' }).state;
  assert.notDeepEqual(a1.players.map((p) => p.cards), b1.players.map((p) => p.cards), 'cards for the next epoch depend on the secret');
  assert.throws(() => createRound('rs', addrs(10), '0xseed', cfg, ''), /secret/);
});

test('malformed actions are dropped and never corrupt the state', () => {
  const s = fresh(30);
  s.players[2].items.charm = 1;
  const junk = [
    { t: 'useItem', p: 1, item: 'toString' },
    { t: 'useItem', p: 1, item: '__proto__' },
    { t: 'setAbsence', p: 1, n: 'x' },
    { t: 'setAbsence', p: 1, n: 1e9 },
    { t: 'pass', p: 1, target: 'abc' },
    { t: 'pass', p: 1.5, target: 2 },
    { t: 'lantern', p: 99, target: 1 },
    { t: 'credit', p: 1, kind: 'pass', qty: Number.NaN, ref: 'x' },
    { t: 'credit', p: 1, kind: 'gold', qty: 1, ref: 'x' },
    { t: 'nope', p: 1 },
    null,
    { t: 'useItem', p: 2, item: 'smoke' },
    { t: 'credit', p: 2, kind: 'smoke', qty: 1, ref: 'x' },
    { t: 'useItem', p: 2, item: 'charm', memo: '5n' },
  ] as unknown as Action[];
  const out = nextState(s, junk, R(0), cfg, O).state;
  assert.doesNotThrow(() => canonicalJson(out));
  assert.equal(out.players[1].absenceN, null);
  assert.equal(out.players[1].passes, cfg.freePasses);
  assert.equal(out.players[2].items.charm, 0, 'the valid action still applies');
  assert.equal((out.players[2].items as Record<string, number>).smoke, undefined, 'smoke no longer exists');
});

test('a carrier survives one explosion, then the protection is gone', () => {
  const rcfg = withConfig({ eventsEnabled: false, rolesEnabled: true });
  const s = createRound('rc', addrs(40), '0xseed', rcfg, SECRET);
  for (const p of s.players) p.role = 'none';
  s.players[5].role = 'carrier';
  oneCurse(s, 5, 1);
  const r1 = nextState(s, [], R(0), rcfg, O);
  assert.ok(r1.state.players[5].alive, 'first explosion fizzles');
  assert.equal(r1.state.players[5].role, 'none');
  assert.ok(r1.privateNotes[5].some((n) => n.t === 'carrierSaved'));
  assert.equal(r1.publicLog.explosions, 0, 'a fizzle is not a public explosion');
  const s2 = r1.state;
  oneCurse(s2, 5, 1);
  const r2 = nextState(s2, [], R(1), rcfg, O);
  assert.equal(r2.state.players[5].alive, false, 'second explosion kills');
});

test('a round where everyone is a carrier still ends', () => {
  const rcfg = withConfig({ eventsEnabled: false, rolesEnabled: true, seerPct: 0, carrierPct: 100, darknessAt: 2 });
  let s = createRound('rall', addrs(6), '0xseed', rcfg, SECRET);
  assert.ok(s.players.every((p) => p.role === 'carrier'));
  let e = 0;
  while (!s.ended) {
    s = nextState(s, [], R(e), rcfg, { ...O, mutate: true }).state;
    assert.ok(++e < 3000, 'round must terminate');
  }
  assert.equal(aliveIndices(s).length, 1);
});

test('a charmed player is skipped by new curses when anyone else can take them', () => {
  for (let k = 0; k < 20; k++) {
    const s = fresh(14); // 13 survivors after the explosion: exactly one curse respawns
    oneCurse(s, 0, 1); // explodes now: player 0 dies, a fresh curse spawns
    for (const p of s.players) if (p.index !== 0 && p.index !== 1) p.charmUntil = 0;
    s.players[1].charmUntil = -1;
    const out = nextState(s, [], R(k), cfg, O).state;
    assert.equal(out.curses.length, 1);
    assert.equal(out.curses[0].holder, 1, 'only the uncharmed player can receive a new curse');
  }
});

test('a standing order passes every epoch while the list is hidden', () => {
  const s = fresh(12);
  s.darkness = true;
  s.riskList = null;
  s.players[4].absenceN = 3;
  s.players[4].riskStreak = 0;
  const out = nextState(s, [], R(0), cfg, O).state;
  assert.equal(out.players[4].passes, cfg.freePasses - 1);
});

test('a mirror bounce does not shrink the fuse', () => {
  const s = fresh(60);
  oneCurse(s, 0);
  const m = s.players[0].cards[0];
  s.players[m].mirrorUntil = 5;
  const out = nextState(s, [{ t: 'pass', p: 0, target: m }], R(0), cfg, O).state;
  const c = out.curses.find((x) => x.id === 999)!;
  assert.equal(c.holder, 0);
  assert.equal(c.fuse, 100000 - cfg.epochSeconds);
});

import { passPrice, lanternPrice, itemPrice, engineProfile } from '../src/index.ts';

test('prices: passes rise by half the base, lanterns are flat, the second item doubles', () => {
  const c = withConfig({ entryFee: 1 });
  assert.deepEqual([0, 1, 2, 3, 4].map((b) => Number(passPrice(c, b).toFixed(6))), [0.2, 0.3, 0.4, 0.5, 0.6]);
  assert.equal(lanternPrice(c), 0.3);
  assert.equal(itemPrice(c, 'charm', 0), 0.3);
  assert.equal(itemPrice(c, 'charm', 1), 0.6);
  assert.equal(itemPrice(c, 'mirror', 0), 0.4);
  assert.equal(passPrice(withConfig({ entryFee: 10 }), 0), 2, 'prices scale with the room fee');
});

test('profiles turn fuse epochs into seconds for the real epoch length', () => {
  const q = engineProfile('quick', 30);
  assert.equal(q.epochSeconds, 30);
  assert.equal(q.fuseMinStart, 90);
  assert.equal(q.fuseMaxStart, 180);
  assert.equal(q.fuseFloor, 30);
  assert.equal(q.freePasses, 10);
  assert.equal(engineProfile('full', 600).freePasses, 12);
  assert.throws(() => engineProfile('quick', 0));
});

test('credits are counted for the item caps and the verifier rejects too many', () => {
  const s = fresh(20);
  const out = nextState(s, [{ t: 'credit', p: 1, kind: 'mirror', qty: 2, ref: 'a' }], R(0), cfg, O).state;
  assert.equal(privateView(out, 1).mirrorsBought, 2);

  const b = playBundle();
  const forged = structuredClone(b);
  forged.epochs[0].actions.unshift({ t: 'credit', p: 0, kind: 'charm', qty: 3, ref: 'x' });
  assert.ok(verifyBundle(forged).errors.some((e) => /cap/.test(e)), 'three charms break the cap');
  const v1 = structuredClone(b) as unknown as { version: number };
  v1.version = 1;
  assert.equal(verifyBundle(v1 as unknown as RevealBundle).ok, false, 'a v1 bundle is refused');
});
