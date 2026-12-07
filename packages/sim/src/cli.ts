// Monte Carlo simulator. Runs many rounds with bot strategies on the real
// engine and reports duration, win rates and money flows per strategy.
//
//   node packages/sim/src/cli.ts --rounds 300 --players 100
//   node packages/sim/src/cli.ts --rounds 200 --players 8 --profile quick --epoch 30
//   node packages/sim/src/cli.ts --rounds 200 --players 200 --set fuseMinStart=4800 --set curseDivisor=8
//
// --profile quick|full applies the deployment profile (fuses in epochs) for
// --epoch seconds per epoch (default: the engine's epochSeconds). --set values
// apply last; fuse values are seconds, so rescale them with the epoch length.
// --sleep 1|0 turns the 8 hours a day asleep model on or off (default: on
// for epochs of 5 minutes or more, off for short demo epochs).
import {
  Rng,
  createRound,
  nextState,
  withConfig,
  engineProfile,
  DEFAULT_CONFIG,
  computePayouts,
  passPrice,
  lanternPrice,
  aliveIndices,
} from '@curse/engine';
import type { Action, GameConfig, RoundState, PrivateNote, ProfileName } from '@curse/engine';

type Strategy = 'passive' | 'panicky' | 'streak' | 'buyer' | 'smartBuyer' | 'hunter';
const STRATEGIES: Strategy[] = ['passive', 'panicky', 'streak', 'buyer', 'smartBuyer', 'hunter'];

interface Bot {
  strategy: Strategy;
  spent: number; // STRK
  sleepStart: number; // epoch of day when the bot falls asleep (8h)
  knownHolders: Map<number, number>; // target -> epoch learned
}

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
function sets(): Partial<GameConfig> {
  const out: Record<string, number | boolean> = {};
  process.argv.forEach((a, i) => {
    if (a !== '--set') return;
    const [k, v] = process.argv[i + 1].split('=');
    out[k] = v === 'true' ? true : v === 'false' ? false : Number(v);
  });
  return out as Partial<GameConfig>;
}

const rounds = Number(arg('rounds', '200'));
const nPlayers = Number(arg('players', '100'));
const profileArg = arg('profile', '');
const epochArg = Number(arg('epoch', String(DEFAULT_CONFIG.epochSeconds)));
const cfg = withConfig({ ...(profileArg ? engineProfile(profileArg as ProfileName, epochArg) : { epochSeconds: epochArg }), ...sets() });
const SIM_SECRET = '0xsimulation-secret';
const epochsPerDay = Math.round(86400 / cfg.epochSeconds);
const epochsPerHour = 3600 / cfg.epochSeconds;
const sleepModel = arg('sleep', cfg.epochSeconds >= 300 ? '1' : '0') !== '0';

interface Stats {
  durations: number[];
  wins: Record<Strategy, number>;
  count: Record<Strategy, number>;
  spent: Record<Strategy, number>;
  won: Record<Strategy, number>;
  top10: Record<Strategy, number>;
  listHits: number; // listed players that were holders
  listSize: number;
  explosionsAsleep: number;
  explosions: number;
  deathsNoPass: number;
  holderPasses: number;
  allPasses: number;
}
const zero = () => Object.fromEntries(STRATEGIES.map((k) => [k, 0])) as Record<Strategy, number>;
const stats: Stats = { durations: [], wins: zero(), count: zero(), spent: zero(), won: zero(), top10: zero(), listHits: 0, listSize: 0, explosionsAsleep: 0, explosions: 0, deathsNoPass: 0, holderPasses: 0, allPasses: 0 };

const asleep = (bot: Bot, e: number) => {
  if (!sleepModel) return false;
  const t = (e - bot.sleepStart + epochsPerDay * 10) % epochsPerDay;
  return t < Math.round(epochsPerDay / 3);
};

function decide(s: RoundState, bots: Bot[], e: number, rng: Rng): Action[] {
  const actions: Action[] = [];
  const list = new Set(s.riskList ?? []);
  const alive = aliveIndices(s);
  // Longest public streaks, used by hunters and ghosts.
  const suspects = alive.filter((i) => s.players[i].riskStreak >= 3).sort((a, b) => s.players[b].riskStreak - s.players[a].riskStreak);

  for (const p of s.players) {
    const bot = bots[p.index];
    if (!p.alive) {
      if (suspects.length && rng.int(2) === 0) actions.push({ t: 'predict', p: p.index, target: suspects[0] });
      if (rng.int(3) === 0) actions.push({ t: 'haunt', p: p.index, target: rng.pick(alive) });
      continue;
    }
    if (asleep(bot, e)) continue; // absence orders still run inside the engine
    const listed = list.has(p.index);
    const dark = s.riskList === null;
    let wantPass = false;
    switch (bot.strategy) {
      case 'passive': wantPass = listed && p.riskStreak >= 4; break;
      case 'panicky': wantPass = listed || (dark && rng.int(3) === 0); break;
      case 'streak': wantPass = (listed && p.riskStreak >= 2) || (dark && rng.int(4) === 0); break;
      case 'buyer': wantPass = listed || (dark && rng.int(2) === 0); break;
      case 'smartBuyer': wantPass = (listed && p.riskStreak >= 3) || (dark && rng.int(4) === 0); break;
      case 'hunter': wantPass = (listed && p.riskStreak >= 2) || (dark && rng.int(4) === 0); break;
    }
    if (bot.strategy === 'hunter' && p.lanterns === 0 && p.lanternsBought < cfg.maxLanterns && suspects.length && rng.int(6) === 0) {
      const price = lanternPrice(cfg);
      bot.spent += price;
      actions.push({ t: 'credit', p: p.index, kind: 'lantern', qty: 1, ref: `sim-l-${e}-${p.index}` });
      const target = suspects.find((x) => x !== p.index);
      if (target !== undefined) actions.push({ t: 'lantern', p: p.index, target });
    }
    if (bot.strategy === 'hunter') {
      for (const [target, when] of bot.knownHolders) {
        if (e - when <= 1 && s.players[target].alive && p.passes > 0) {
          actions.push({ t: 'accuse', p: p.index, target });
          bot.knownHolders.delete(target);
          break;
        }
      }
    }
    if (wantPass) {
      if (p.passes === 0 && (bot.strategy === 'buyer' || bot.strategy === 'smartBuyer') && p.passesBought < cfg.maxPassPurchases) {
        bot.spent += passPrice(cfg, p.passesBought);
        actions.push({ t: 'credit', p: p.index, kind: 'pass', qty: 1, ref: `sim-p-${e}-${p.index}` });
        actions.push({ t: 'pass', p: p.index, target: rng.pick(p.cards) });
      } else if (p.passes > 0 && p.cards.length) {
        actions.push({ t: 'pass', p: p.index, target: rng.pick(p.cards) });
      }
    }
  }
  return actions;
}

for (let r = 0; r < rounds; r++) {
  const addrs = Array.from({ length: nPlayers }, (_, i) => `0x${(i + 1).toString(16)}`);
  const setupRng = Rng.from('sim', r);
  const bots: Bot[] = addrs.map((_, i) => ({
    strategy: STRATEGIES[i % STRATEGIES.length],
    spent: cfg.entryFee,
    sleepStart: setupRng.int(epochsPerDay),
    knownHolders: new Map(),
  }));
  let s = createRound(`sim${r}`, addrs, `0xsimseed${r}`, cfg, SIM_SECRET);
  // Everybody sets an absence order of 2 before sleeping.
  const initial: Action[] = s.players.map((p) => ({ t: 'setAbsence', p: p.index, n: 2 }));
  let pending = initial;
  let e = 0;
  while (!s.ended && e < 5000) {
    const rng = Rng.from('decide', r, e);
    if (s.riskList) {
      const holders = new Set(s.curses.map((c) => c.holder));
      stats.listSize += s.riskList.length;
      stats.listHits += s.riskList.filter((i) => holders.has(i)).length;
    }
    const actions = [...pending, ...decide(s, bots, e, rng)];
    const holdersNow = new Set(s.curses.map((c) => c.holder));
    for (const a of actions) if (a.t === 'pass') { stats.allPasses++; if (holdersNow.has(a.p)) stats.holderPasses++; }
    pending = [];
    const res = nextState(s, actions, `0xsimR${r}-${e}`, cfg, { secret: SIM_SECRET, mutate: true });
    s = res.state;
    for (const idx of res.publicLog.eliminated) {
      stats.explosions++;
      if (asleep(bots[idx], e)) stats.explosionsAsleep++;
      if (s.players[idx].passes === 0) stats.deathsNoPass++;
    }
    for (const [pi, notes] of Object.entries(res.privateNotes)) {
      for (const n of notes as PrivateNote[]) {
        if (n.t === 'lantern' && n.holds) bots[Number(pi)].knownHolders.set(n.target, e + 1);
      }
    }
    e++;
  }
  stats.durations.push((e * cfg.epochSeconds) / 3600);
  const pool = bots.reduce((a, b) => a + b.spent, 0);
  const payout = computePayouts(s, BigInt(Math.round(pool * 1000)), cfg);
  bots.forEach((b, i) => {
    stats.count[b.strategy]++;
    stats.spent[b.strategy] += b.spent;
    stats.won[b.strategy] += Number(payout.amounts[i]) / 1000;
  });
  stats.wins[bots[s.winner!].strategy]++;
  payout.ranking.slice(0, 10).forEach((i) => stats.top10[bots[i].strategy]++);
}

const d = [...stats.durations].sort((a, b) => a - b);
const q = (x: number) => d[Math.min(d.length - 1, Math.floor(x * d.length))].toFixed(1);
console.log(`rounds=${rounds} players=${nPlayers} epoch=${cfg.epochSeconds}s profile=${profileArg || 'none'} sleep=${sleepModel ? 'on' : 'off'} entryFee=${cfg.entryFee}`);
console.log(`duration hours: p10=${q(0.1)} median=${q(0.5)} p90=${q(0.9)} max=${d[d.length - 1].toFixed(1)}`);
if (cfg.epochSeconds < 300) {
  const m = (x: number) => (d[Math.min(d.length - 1, Math.floor(x * d.length))] * 60).toFixed(1);
  console.log(`duration minutes: p10=${m(0.1)} median=${m(0.5)} p90=${m(0.9)} max=${(d[d.length - 1] * 60).toFixed(1)}`);
}
console.log(`At Risk list: avg size ${(stats.listSize / Math.max(1, stats.durations.reduce((a, b) => a + b, 0) * epochsPerHour)).toFixed(1)}, holders per listed name ${(stats.listHits / Math.max(1, stats.listSize)).toFixed(3)}`);
if (sleepModel) console.log(`eliminated while asleep: ${((100 * stats.explosionsAsleep) / Math.max(1, stats.explosions)).toFixed(1)}% (asleep 1/3 of the day)`);
console.log(`victims with 0 passes left: ${((100 * stats.deathsNoPass) / Math.max(1, stats.explosions)).toFixed(1)}%, manual passes made by a real holder: ${((100 * stats.holderPasses) / Math.max(1, stats.allPasses)).toFixed(1)}%`);
console.log('strategy   win%   top10%   avg spent   avg payout   net');
for (const k of STRATEGIES) {
  const n = stats.count[k];
  const winPct = (100 * stats.wins[k]) / rounds;
  const topPct = (100 * stats.top10[k]) / (rounds * 10);
  const sp = stats.spent[k] / n;
  const wo = stats.won[k] / n;
  console.log(`${k.padEnd(9)} ${winPct.toFixed(1).padStart(5)}  ${topPct.toFixed(1).padStart(6)}   ${sp.toFixed(1).padStart(9)}   ${wo.toFixed(1).padStart(10)}   ${(wo - sp).toFixed(1).padStart(5)}`);
}
