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
  smokeDecoys: number;

  // Darkness (endgame)
  darknessAt: number; // survivors <= this: list hidden, +1 pass, faster fuses
  darknessFuseNum: number;
  darknessFuseDen: number;

  // Items
  charmEpochs: number;
  mirrorEpochs: number;
  maxLanterns: number;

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

  // Prices in STRK (the contract enforces its own copy in wei)
  entryFee: number;
  passBasePrice: number;
  lanternBasePrice: number;
  charmPrice: number;
  mirrorPrice: number;
  smokePrice: number;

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

  freePasses: 10,
  maxPassPurchases: 5,

  riskMultiplier: 3,
  riskMinPct: 20,
  ghostHauntCapPct: 30,
  smokeDecoys: 3,

  darknessAt: 10,
  darknessFuseNum: 3,
  darknessFuseDen: 2,

  charmEpochs: 1,
  mirrorEpochs: 6,
  maxLanterns: 3,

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
  passBasePrice: 2,
  lanternBasePrice: 5,
  charmPrice: 3,
  mirrorPrice: 4,
  smokePrice: 2,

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

// Price of the next pass for a player who already bought `bought` passes.
export function passPrice(cfg: GameConfig, bought: number): number {
  return cfg.passBasePrice * 2 ** bought;
}

// Lantern price never drops below twice the player's next pass price, so
// "Lantern then Accuse" can never be a cheap way to farm passes.
export function lanternPrice(cfg: GameConfig, lanternsBought: number, passesBought: number): number {
  return Math.max(cfg.lanternBasePrice * 2 ** lanternsBought, 2 * passPrice(cfg, passesBought));
}

// Items double in price each time a player buys one of the same kind (the
// contract does the same), so nobody can buy lasting immunity with Mirrors.
export function itemPrice(cfg: GameConfig, kind: 'charm' | 'mirror' | 'smoke', bought: number): number {
  const base = kind === 'charm' ? cfg.charmPrice : kind === 'mirror' ? cfg.mirrorPrice : cfg.smokePrice;
  return base * 2 ** bought;
}
