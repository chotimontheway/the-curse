export interface PayoutBps {
  first: number;
  second: number;
  third: number;
  places4to10: number;
  hunters: number;
  ghosts: number;
  treasury: number;
}

export interface GameConfig {
  epochSeconds: number;
  minPlayers: number;
  maxPlayers: number;

  // Curses
  curseDivisor: number; // target active curses = ceil(survivors / curseDivisor)
  curseCapDivisor: number; // splits never push curses above ceil(survivors / curseCapDivisor)
  fuseMinStart: number; // seconds
  fuseMaxStart: number; // seconds
  fuseShrinkPct: number; // remaining fuse shrinks by this % on every move
  fuseFloor: number; // seconds, a move never pushes the fuse below this
  splitAfterEpochs: number; // a curse unmoved this many epochs spawns a twin
  incubationEpochs: number; // after moving, a curse cannot move again for this many epochs

  // Passes
  freePasses: number;
  maxPassPurchases: number;

  // At Risk list
  riskMultiplier: number; // list size >= riskMultiplier * active curses
  riskMinPct: number; // list size >= this % of survivors
  ghostHauntCapPct: number; // ghost additions capped at this % of the base list

  // Darkness (endgame)
  darknessAt: number; // survivors <= this: list hidden, +1 pass, faster fuses
  darknessFuseNum: number;
  darknessFuseDen: number;
  darknessCurses: number; // Darkness keeps at least this many curses while survivors allow

  // Items. Charm is a ward against curses that arrive by chance (new curses,
  // splits, Whirlwind, Antidote redirects) but not against passes.
  charmEpochs: number;
  mirrorEpochs: number;
  maxLanterns: number;
  maxCharms: number;
  maxMirrors: number;

  // Events
  eventsEnabled: boolean;
  eventEveryEpochs: number;
  eventJitterEpochs: number;

  // Safety valve: after this many epochs every fuse ticks 3x
  hardCapEpochs: number;

  // Hidden roles
  rolesEnabled: boolean;
  seerPct: number;
  carrierPct: number;
  seerLanternEveryEpochs: number;
  carrierBonusPoints: number;
  carrierBonusSurvivorPct: number;

  // The room's entry fee in STRK. Every price is basis points of it; the
  // contract charges the same formulas in wei.
  entryFee: number;
  passBps: number; // first extra pass
  passStepBps: number; // each further pass costs this much more
  lanternBps: number; // flat
  charmBps: number; // doubles per Charm bought
  mirrorBps: number; // doubles per Mirror bought

  payoutBps: PayoutBps;
}

export const DEFAULT_CONFIG: GameConfig = {
  epochSeconds: 600,
  minPlayers: 50,
  maxPlayers: 200,

  curseDivisor: 15,
  curseCapDivisor: 6,
  fuseMinStart: 4800,
  fuseMaxStart: 9600,
  fuseShrinkPct: 15,
  fuseFloor: 600,
  splitAfterEpochs: 6,
  incubationEpochs: 0,

  freePasses: 12,
  maxPassPurchases: 5,

  riskMultiplier: 3,
  riskMinPct: 20,
  ghostHauntCapPct: 30,

  darknessAt: 10,
  darknessFuseNum: 3,
  darknessFuseDen: 2,
  darknessCurses: 2,

  charmEpochs: 3,
  mirrorEpochs: 3,
  maxLanterns: 3,
  maxCharms: 2,
  maxMirrors: 2,

  eventsEnabled: true,
  eventEveryEpochs: 36,
  eventJitterEpochs: 6,

  hardCapEpochs: 432,

  rolesEnabled: false,
  seerPct: 5,
  carrierPct: 5,
  seerLanternEveryEpochs: 144,
  carrierBonusPoints: 3,
  carrierBonusSurvivorPct: 25,

  entryFee: 10,
  passBps: 2000,
  passStepBps: 1000,
  lanternBps: 3000,
  charmBps: 3000,
  mirrorBps: 4000,

  payoutBps: {
    first: 3500,
    second: 1500,
    third: 1000,
    places4to10: 1000,
    hunters: 1000,
    ghosts: 1000,
    treasury: 1000,
  },
};

export function withConfig(overrides: Partial<GameConfig> = {}): GameConfig {
  return { ...DEFAULT_CONFIG, ...overrides, payoutBps: { ...DEFAULT_CONFIG.payoutBps, ...(overrides.payoutBps ?? {}) } };
}

// Deployment profiles. Fuses are given in epochs and turned into seconds for
// the real epoch length, so the engine clock always matches the server's.
export type ProfileName = 'quick' | 'full';
const PROFILE_EPOCHS: Record<ProfileName, { fuseMin: number; fuseMax: number; fuseFloor: number; splitAfterEpochs: number; freePasses: number }> = {
  quick: { fuseMin: 3, fuseMax: 6, fuseFloor: 1, splitAfterEpochs: 3, freePasses: 10 },
  full: { fuseMin: 8, fuseMax: 16, fuseFloor: 1, splitAfterEpochs: 6, freePasses: 12 },
};

export function engineProfile(name: ProfileName, epochSeconds: number): Partial<GameConfig> {
  const p = PROFILE_EPOCHS[name];
  if (!p) throw new Error(`unknown profile ${name}`);
  if (!(epochSeconds > 0) || !Number.isInteger(epochSeconds)) throw new Error('epochSeconds must be a positive integer');
  return {
    epochSeconds,
    fuseMinStart: p.fuseMin * epochSeconds,
    fuseMaxStart: p.fuseMax * epochSeconds,
    fuseFloor: p.fuseFloor * epochSeconds,
    splitAfterEpochs: p.splitAfterEpochs,
    freePasses: p.freePasses,
  };
}

const bpsOf = (cfg: GameConfig, bps: number) => (cfg.entryFee * bps) / 10000;

// Price of the next pass for a player who already bought `bought` passes:
// 0.2, 0.3, 0.4, 0.5, 0.6 of the entry fee with the default numbers.
export function passPrice(cfg: GameConfig, bought: number): number {
  return bpsOf(cfg, cfg.passBps + cfg.passStepBps * bought);
}

// Lanterns cost the same every time.
export function lanternPrice(cfg: GameConfig): number {
  return bpsOf(cfg, cfg.lanternBps);
}

// The second Charm or Mirror costs twice the first (each is capped at 2).
export function itemPrice(cfg: GameConfig, kind: 'charm' | 'mirror', bought: number): number {
  return bpsOf(cfg, kind === 'charm' ? cfg.charmBps : cfg.mirrorBps) * 2 ** bought;
}

export function itemCap(cfg: GameConfig, kind: 'charm' | 'mirror'): number {
  return kind === 'charm' ? cfg.maxCharms : cfg.maxMirrors;
}
