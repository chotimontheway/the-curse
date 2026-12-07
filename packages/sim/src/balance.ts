// Balance experiments on the real engine. Prices are in entry-fee units.
//
//   node packages/sim/src/balance.ts base 400 8 quick       one round shape: length, list quality, deaths
//   node packages/sim/src/balance.ts items 1500 8 quick     one test seat per policy, same seeds
//   SEATS=10 node packages/sim/src/balance.ts items 150 100 full
//   K=3 node packages/sim/src/balance.ts team 1000 20 quick  colluding seats against solo seats
//
// Policies: base, never, eager, buy5, selfLantern, charm2, mirror2, mirrorDark2, antidote.
// EXTRA='{"mirrorEpochs":6}' overrides engine config fields.
import { Rng, createRound, nextState, withConfig, engineProfile, computePayouts, passPrice, lanternPrice, itemPrice, aliveIndices } from '@curse/engine';

const [exp = 'base', R0 = '500', N0 = '8', prof = 'quick'] = process.argv.slice(2);
const ROUNDS = Number(R0), N = Number(N0);
const SECRET = '0xbalance';

function profile(name: string, n: number, extra: Record<string, unknown> = {}) {
  if (name === 'quick') {
    const min = 4; // the demo: 30 s epochs, rooms of 4 to 40
    return withConfig({ entryFee: 1, ...engineProfile('quick', 30), minPlayers: min, maxPlayers: 40, darknessAt: Math.min(10, Math.max(2, Math.floor(min / 2))), ...extra });
  }
  return withConfig({ entryFee: 1, ...engineProfile('full', 600), ...extra }); // mainnet design: 10 minute epochs
}
const EXTRA = process.env.EXTRA ? JSON.parse(process.env.EXTRA) : {};
const cfg = profile(prof, N, EXTRA);
const SLEEP = prof === 'full'; // humans asleep 1/3 of the day on 10 minute epochs
const epochsPerDay = Math.round(86400 / cfg.epochSeconds);

type Pop = 'passive' | 'panicky' | 'streak' | 'smartBuyer' | 'hunter';
const MIX: Pop[] = ['streak', 'streak', 'passive', 'smartBuyer', 'hunter', 'panicky'];

interface Seat { pop: Pop; spent: number; sleep: number; known: Map<number, number>; selfHeld: null | { e: number; holds: boolean }; lanternsUsed: number; bought: Record<string, number> }

function run(policy: string, seedTag: string, testSeats: number[]) {
  const out = { rank: 0, pool: 0, win: 0, pay: 0, spent: 0, epochs: 0, hunterShare: 0, metrics: null as any };
  const M = { streakSeen: new Map<number, [number, number]>(), arrivePass: 0, arriveSpawn: 0, arriveOther: 0, splits: 0, deaths0: 0, deaths: 0, darkEpochs: 0 };
  for (let r = 0; r < ROUNDS; r++) {
    const addrs = Array.from({ length: N }, (_, i) => `0x${(i + 1).toString(16)}`);
    const srng = Rng.from('setup', seedTag, r);
    const seats: Seat[] = addrs.map((_, i) => ({ pop: MIX[i % MIX.length], spent: cfg.entryFee, sleep: srng.int(epochsPerDay), known: new Map(), selfHeld: null, lanternsUsed: 0, bought: {} }));
    let s = createRound(`b${r}`, addrs, `0xseed${seedTag}${r}`, cfg, SECRET);
    let pending: any[] = SLEEP ? s.players.map((p) => ({ t: 'setAbsence', p: p.index, n: 2 })) : [];
    if (policy === 'antidote') for (const t of testSeats) pending.push({ t: 'credit', p: t, kind: 'antidote', qty: 1, ref: `a${t}` });
    let e = 0;
    const team = new Set(testSeats);
    while (!s.ended && e < 3000) {
      const rng = Rng.from('act', seedTag, r, e);
      const acts: any[] = [...pending];
      pending = [];
      const list = new Set<number>(s.riskList ?? []);
      const dark = s.riskList === null;
      const alive = aliveIndices(s);
      const holders = new Set(s.curses.map((c: any) => c.holder));
      if (dark) M.darkEpochs++;
      // list informativeness by streak
      if (!dark) for (const i of alive) { const k = Math.min(6, s.players[i].riskStreak); if (k === 0) continue; const v = M.streakSeen.get(k) ?? [0, 0]; v[0]++; if (holders.has(i)) v[1]++; M.streakSeen.set(k, v); }
      const suspects = alive.filter((i) => s.players[i].riskStreak >= 3).sort((a, b) => s.players[b].riskStreak - s.players[a].riskStreak);
      const buy = (p: number, kind: string, price: number) => { seats[p].spent += price; seats[p].bought[kind] = (seats[p].bought[kind] ?? 0) + 1; acts.push({ t: 'credit', p, kind, qty: 1, ref: `${kind}${e}${p}` }); };
      const asleep = (i: number) => SLEEP && ((e - seats[i].sleep + epochsPerDay * 10) % epochsPerDay) < Math.round(epochsPerDay / 3);
      for (const p of s.players) {
        const i = p.index, seat = seats[i];
        if (!p.alive) {
          if (suspects.length && rng.int(2) === 0) acts.push({ t: 'predict', p: i, target: suspects[0] });
          if (rng.int(3) === 0) acts.push({ t: 'haunt', p: i, target: rng.pick(alive) });
          continue;
        }
        if (asleep(i)) continue;
        const listed = list.has(i);
        const isTest = team.has(i);
        const pol = isTest ? policy : 'pop';
        let want = false;
        const streakRule = (listed && p.riskStreak >= 2) || (dark && rng.int(4) === 0);
        if (pol === 'pop') {
          switch (seat.pop) {
            case 'passive': want = listed && p.riskStreak >= 4; break;
            case 'panicky': want = listed || (dark && rng.int(3) === 0); break;
            case 'streak': want = streakRule; break;
            case 'smartBuyer': want = (listed && p.riskStreak >= 3) || (dark && rng.int(4) === 0); break;
            case 'hunter': want = streakRule; break;
          }
          if (seat.pop === 'hunter') {
            if (p.lanterns === 0 && p.lanternsBought < cfg.maxLanterns && suspects.length && rng.int(6) === 0) {
              const t = suspects.find((x) => x !== i);
              if (t !== undefined) { buy(i, 'lantern', lanternPrice(cfg)); acts.push({ t: 'lantern', p: i, target: t }); }
            }
            for (const [t, when] of seat.known) if (e - when <= 1 && s.players[t].alive && p.passes > 0) { acts.push({ t: 'accuse', p: i, target: t }); seat.known.delete(t); break; }
          }
          if (want && p.cards.length) {
            if (p.passes === 0 && seat.pop === 'smartBuyer' && p.passesBought < cfg.maxPassPurchases) buy(i, 'pass', passPrice(cfg, p.passesBought));
            if (p.passes > 0 || seat.pop === 'smartBuyer') acts.push({ t: 'pass', p: i, target: rng.pick(p.cards) });
          }
          continue;
        }
        // ---- test policies
        want = streakRule;
        if (pol === 'never') want = false;
        if (pol === 'eager') want = listed || dark;
        if (pol === 'selfLantern' || pol === 'team') {
          // look at yourself once you are listed, pass only when you hold
          const known = seat.selfHeld;
          if (listed && (!known || e - known.e > 2) && p.lanternsBought < cfg.maxLanterns) {
            if (p.lanterns === 0) buy(i, 'lantern', lanternPrice(cfg));
            acts.push({ t: 'lantern', p: i, target: i });
            want = false;
          } else if (known && e - known.e <= 2) want = known.holds;
        }
        if (pol === 'buy5' && want && p.passes === 0 && p.passesBought < cfg.maxPassPurchases) buy(i, 'pass', passPrice(cfg, p.passesBought));
        if (pol.startsWith('charm')) {
          const K = Math.min(cfg.maxCharms, Number(pol.slice(5) || 2));
          // shield while you are probably clean (not listed), the moments a curse can only arrive from outside
          if (!listed && p.charmUntil < e) {
            if (p.items.charm === 0 && (seat.bought.charm ?? 0) < K) buy(i, 'charm', itemPrice(cfg, 'charm', seat.bought.charm ?? 0));
            if (p.items.charm > 0 || (seat.bought.charm ?? 0) > 0) acts.push({ t: 'useItem', p: i, item: 'charm' });
          }
        }
        if (pol.startsWith('mirror')) {
          const lateOnly = pol.startsWith('mirrorDark');
          const K = Math.min(cfg.maxMirrors, Number(pol.slice(lateOnly ? 10 : 6) || 2));
          if (p.mirrorUntil < e && (!lateOnly || s.darkness)) {
            if (p.items.mirror === 0 && (seat.bought.mirror ?? 0) < K) buy(i, 'mirror', itemPrice(cfg, 'mirror', seat.bought.mirror ?? 0));
            acts.push({ t: 'useItem', p: i, item: 'mirror' });
          }
        }
        if (pol === 'antidote' && p.items.antidote > 0 && ((listed && p.riskStreak >= 3) || (dark && rng.int(3) === 0))) { acts.push({ t: 'useItem', p: i, item: 'antidote' }); want = false; }
        if (pol === 'team') {
          // share lantern hits across the team and pile accusations on them
          for (const [t, when] of seat.known) if (e - when <= 1 && s.players[t].alive && !team.has(t) && p.passes > 0) { acts.push({ t: 'accuse', p: i, target: t }); break; }
          const t = suspects.find((x) => !team.has(x));
          if (t !== undefined && p.lanternsBought < cfg.maxLanterns && rng.int(4) === 0 && !(listed && !seat.selfHeld)) { if (p.lanterns === 0) buy(i, 'lantern', lanternPrice(cfg)); acts.push({ t: 'lantern', p: i, target: t }); }
        }
        if (want && p.cards.length && (p.passes > 0 || pol === 'buy5')) {
          const cards = pol === 'team' ? (p.cards.filter((c: number) => !team.has(c)).length ? p.cards.filter((c: number) => !team.has(c)) : p.cards) : p.cards;
          acts.push({ t: 'pass', p: i, target: rng.pick(cards) });
        }
      }
      const before = new Map<number, number>(s.curses.map((c: any) => [c.id, c.holder]));
      const res = nextState(s, acts, `0xR${seedTag}${r}-${e}`, cfg, { secret: SECRET, mutate: true });
      s = res.state;
      for (const c of s.curses as any[]) {
        if (!before.has(c.id)) { if (c.lastMoveEpoch === e && res.publicLog.eliminated.length === 0) M.splits++; M.arriveSpawn++; }
        else if (before.get(c.id) !== c.holder) M.arrivePass++;
      }
      for (const idx of res.publicLog.eliminated) { M.deaths++; if (s.players[idx].passes === 0) M.deaths0++; }
      for (const [pi, notes] of Object.entries(res.privateNotes)) for (const n of notes as any[]) {
        const me = Number(pi);
        if (n.t === 'lantern') {
          if (n.target === me) seats[me].selfHeld = { e: e + 1, holds: n.holds };
          else if (n.holds) { if (team.has(me)) for (const t of team) seats[t].known.set(n.target, e + 1); else seats[me].known.set(n.target, e + 1); }
        }
      }
      e++;
    }
    const pool = seats.reduce((a, b) => a + b.spent, 0);
    out.pool += pool / N;
    const pay = computePayouts(s, BigInt(Math.round(pool * 1e6)), cfg);
    for (const t of testSeats) out.rank += pay.ranking.indexOf(t) / (N - 1);
    for (const t of testSeats) { out.pay += Number(pay.amounts[t]) / 1e6; out.spent += seats[t].spent; if (s.winner === t) out.win++; }
    const hp = s.players.reduce((a: number, p: any) => a + p.hunterPoints, 0);
    if (hp) out.hunterShare += testSeats.reduce((a, t) => a + s.players[t].hunterPoints, 0) / hp;
    out.epochs += e;
  }
  out.metrics = M;
  return out;
}

function line(label: string, o: any, k: number) {
  const n = ROUNDS * k;
  return `${label.padEnd(12)} rank ${(100 * o.rank / n).toFixed(1).padStart(4)}  win ${(100 * o.win / ROUNDS / k).toFixed(1).padStart(5)}%  pay ${(o.pay / n).toFixed(3)}  spent ${(o.spent / n).toFixed(3)}  net ${((o.pay - o.spent) / n).toFixed(3)}  epochs ${(o.epochs / ROUNDS).toFixed(1)}  pot/N ${(o.pool / ROUNDS).toFixed(2)}`;
}

if (exp === 'base') {
  const o = run('base', 'x', [0]);
  const M = o.metrics;
  console.log(`profile ${prof} N=${N} rounds=${ROUNDS} fuse ${cfg.fuseMinStart}-${cfg.fuseMaxStart}s epoch ${cfg.epochSeconds}s darknessAt ${cfg.darknessAt}`);
  console.log(line('base', o, 1));
  console.log('P(holder | streak k):', [...M.streakSeen.entries()].sort((a, b) => a[0] - b[0]).map(([k, [n, h]]) => `${k}:${(h / n).toFixed(2)}`).join('  '));
  console.log(`curse arrivals: by move ${M.arrivePass}, new curse ${M.arriveSpawn} (of which split ${M.splits}); deaths ${M.deaths}, victims with 0 passes ${(100 * M.deaths0 / M.deaths).toFixed(0)}%; dark epochs/round ${(M.darkEpochs / ROUNDS).toFixed(1)}`);
} else if (exp === 'items') {
  const pols = (process.env.POLS ?? 'base,never,eager,buy5,selfLantern,charm2,mirror2,mirrorDark2,antidote').split(',');
  console.log(`profile ${prof} N=${N} rounds=${ROUNDS} (one test seat, same seeds)`);
  const K = Number(process.env.SEATS ?? 1);
  const ts = Array.from({ length: K }, (_, i) => i * Math.floor(N / K));
  for (const p of pols) console.log(line(p, run(p, 'y', ts), K));
} else if (exp === 'team') {
  const k = Number(process.env.K ?? 3);
  const seats = Array.from({ length: k }, (_, i) => i * 2);
  const a = run('base', 'z', seats), b = run('team', 'z', seats);
  console.log(`profile ${prof} N=${N} team of ${k}`);
  console.log(line('solo x' + k, a, k), ` hunter share ${(100 * a.hunterShare / ROUNDS).toFixed(0)}%`);
  console.log(line('team x' + k, b, k), ` hunter share ${(100 * b.hunterShare / ROUNDS).toFixed(0)}%`);
}
