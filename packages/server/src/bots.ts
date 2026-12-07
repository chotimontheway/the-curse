import { Rng, aliveIndices, DEFAULT_CONFIG } from '@curse/engine';
import type { Action, RoundState } from '@curse/engine';
import { stark, ec, num } from 'starknet';
import type { RoundRunner } from './runner.ts';

// Where bots get their seats and buy from. Local mode gives both; Starknet house
// players join on-chain elsewhere and never buy (every purchase would be a transaction).
export interface BotHost {
  join?(roundId: string, addr: string): void;
  buy?(roundId: string, addr: string, kind: BuyKind, qty: number): void;
}

type BuyKind = 'pass' | 'lantern' | 'charm' | 'mirror';

type Strategy = 'passive' | 'streak' | 'smartBuyer' | 'hunter' | 'panicky';
const MIX: Strategy[] = ['streak', 'streak', 'passive', 'smartBuyer', 'hunter', 'panicky'];

interface Bot {
  addr: string;
  strategy: Strategy;
  known: Map<number, number>; // lantern hits: target -> epoch
}

export function makeBotAddress(): string {
  return num.toHex(BigInt(ec.starkCurve.getStarkKey(stark.randomAddress())));
}

// Bots so one human can play a full room. They use only public information
// plus their own private view, like a human would.
export class BotManager {
  private bots = new Map<string, Bot>();
  private host: BotHost;

  constructor(host: BotHost) {
    this.host = host;
  }

  add(addr: string): void {
    const a = num.toHex(BigInt(addr));
    if (!this.bots.has(a)) this.bots.set(a, { addr: a, strategy: MIX[this.bots.size % MIX.length], known: new Map() });
  }

  join(roundId: string, count: number): void {
    if (!this.host.join) return;
    for (let i = 0; i < count; i++) {
      const addr = makeBotAddress();
      try {
        this.host.join(roundId, addr);
        this.add(addr);
      } catch {
        return;
      }
    }
  }

  private buy(roundId: string, addr: string, kind: BuyKind): void {
    try {
      this.host.buy?.(roundId, addr, kind, 1);
    } catch {
      /* limit or funds */
    }
  }

  isBot(addr: string): boolean {
    return this.bots.has(num.toHex(BigInt(addr)));
  }

  act(runner: RoundRunner): void {
    const s = runner.state;
    if (!s || runner.phase !== 'open') return;
    const cfg = runner.config ?? DEFAULT_CONFIG;
    const rng = Rng.from('bots', runner.roundId, s.epoch, Date.now());
    // Somebody just exploded: a new curse spawns at random, which a Charm wards off.
    const lastLog = runner.lastLog;
    const justEliminated = !!lastLog && lastLog.eliminated.length > 0;
    const alive = aliveIndices(s);
    const suspects = alive.filter((i) => s.players[i].riskStreak >= 3).sort((a, b) => s.players[b].riskStreak - s.players[a].riskStreak);
    const list = new Set(s.riskList ?? []);
    for (const p of s.players) {
      const bot = this.bots.get(num.toHex(BigInt(p.addr)));
      if (!bot) continue;
      const tryDo = (a: Action) => {
        try {
          const out = runner.submit(p.addr, s.epoch, a);
          if (out.lantern?.holds) bot.known.set(out.lantern.target, s.epoch);
        } catch {
          /* invalid moves are simply skipped */
        }
      };
      if (!p.alive) {
        if (suspects.length && rng.int(2) === 0) tryDo({ t: 'predict', p: p.index, target: suspects[0] });
        if (rng.int(3) === 0) tryDo({ t: 'haunt', p: p.index, target: rng.pick(alive) });
        continue;
      }
      const listed = list.has(p.index);
      const dark = s.riskList === null;
      let wantPass = false;
      switch (bot.strategy) {
        case 'passive': wantPass = listed && p.riskStreak >= 4; break;
        case 'panicky': wantPass = listed || (dark && rng.int(3) === 0); break;
        case 'streak': wantPass = (listed && p.riskStreak >= 2) || (dark && rng.int(4) === 0); break;
        case 'smartBuyer': wantPass = (listed && p.riskStreak >= 3) || (dark && rng.int(4) === 0); break;
        case 'hunter': wantPass = (listed && p.riskStreak >= 2) || (dark && rng.int(4) === 0); break;
      }
      if (bot.strategy === 'hunter') {
        if (p.lanterns === 0 && p.lanternsBought < cfg.maxLanterns && suspects.length && rng.int(5) === 0) {
          this.buy(runner.roundId, p.addr, 'lantern');
        } else if (p.lanterns > 0 && suspects.length) {
          const t = suspects.find((x) => x !== p.index);
          if (t !== undefined) tryDo({ t: 'lantern', p: p.index, target: t });
        }
        for (const [target, when] of bot.known) {
          if (s.epoch - when <= 1 && s.players[target].alive && p.passes > 0) {
            tryDo({ t: 'accuse', p: p.index, target });
            bot.known.delete(target);
            break;
          }
        }
      }
      if (wantPass && p.cards.length) {
        if (p.passes === 0 && bot.strategy === 'smartBuyer' && p.passesBought < cfg.maxPassPurchases) {
          this.buy(runner.roundId, p.addr, 'pass');
        }
        tryDo({ t: 'pass', p: p.index, target: rng.pick(p.cards) });
      }
      // Charm: a ward against curses that arrive by chance, not against passes.
      // Worth it while unlisted, right after an elimination spawns a new curse.
      const charmActive = p.charmUntil >= s.epoch;
      if (p.items.charm === 0 && p.bought.charm < cfg.maxCharms && rng.int(40) === 0) {
        this.buy(runner.roundId, p.addr, 'charm');
      } else if (p.items.charm > 0 && !charmActive && !listed && justEliminated) {
        tryDo({ t: 'useItem', p: p.index, item: 'charm' });
      }
      // Mirror: a smart buyer arms one when the list keeps naming them.
      const mirrorArmed = p.mirrorUntil >= s.epoch;
      if (bot.strategy === 'smartBuyer' && listed && p.riskStreak >= 2 && !mirrorArmed) {
        if (p.items.mirror > 0) tryDo({ t: 'useItem', p: p.index, item: 'mirror' });
        else if (p.bought.mirror < cfg.maxMirrors && rng.int(3) === 0) this.buy(runner.roundId, p.addr, 'mirror');
      }
    }
  }
}

export type { RoundState };
