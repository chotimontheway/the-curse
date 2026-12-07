export type Role = 'none' | 'seer' | 'carrier';
export type ItemKind = 'charm' | 'mirror' | 'antidote';
export type CreditKind = 'pass' | 'lantern' | ItemKind;
export type EventKind = 'bloodMoon' | 'fog' | 'whirlwind' | 'nightMarket' | 'freePassage';

export interface PlayerState {
  index: number;
  addr: string;
  alive: boolean;
  eliminatedEpoch: number | null;
  passes: number;
  passesBought: number;
  lanterns: number;
  lanternsBought: number;
  items: Record<ItemKind, number>;
  bought: { charm: number; mirror: number }; // credited purchases, for the caps
  charmUntil: number; // warded while epoch <= charmUntil (curses that arrive by chance)
  mirrorUntil: number; // mirror armed while epoch <= mirrorUntil
  shieldUntil: number; // after an Antidote: nothing lands on this player, passes included
  hunterPoints: number;
  ghostPoints: number;
  role: Role;
  absenceN: number | null; // standing order: pass if listed N epochs in a row
  riskStreak: number; // consecutive published lists containing this player
  cards: number[]; // dealt for the current epoch
}

export interface Curse {
  id: number;
  holder: number;
  fuse: number; // seconds left, secret
  lastMoveEpoch: number;
  unmovedEpochs: number;
}

export interface ActiveEvent {
  kind: EventKind;
  startEpoch: number;
  endEpoch: number; // inclusive
}

export interface RoundState {
  version: 1;
  roundId: string;
  epoch: number; // the epoch currently open for actions
  ended: boolean;
  startPlayers: number;
  players: PlayerState[];
  curses: Curse[];
  nextCurseId: number;
  riskList: number[] | null; // published for the current epoch, null when hidden
  riskHistory: (number[] | null)[]; // riskHistory[e] = list published for epoch e
  darkness: boolean;
  event: ActiveEvent | null;
  upcomingEvent: ActiveEvent | null;
  nextEventEpoch: number;
  eliminationOrder: number[]; // first eliminated first
  winner: number | null;
  carrierBonusPaid: boolean;
}

export type Action =
  | { t: 'credit'; p: number; kind: CreditKind; qty: number; ref: string }
  | { t: 'useItem'; p: number; item: ItemKind }
  | { t: 'lantern'; p: number; target: number }
  | { t: 'accuse'; p: number; target: number }
  | { t: 'pass'; p: number; target: number }
  | { t: 'haunt'; p: number; target: number }
  | { t: 'predict'; p: number; target: number }
  | { t: 'setAbsence'; p: number; n: number | null };

export type PrivateNote =
  | { t: 'lantern'; target: number; holds: boolean }
  | { t: 'accusation'; target: number; correct: boolean }
  | { t: 'passesChanged'; delta: number; reason: 'accused' | 'darkness' | 'seer' | 'credit' }
  | { t: 'mirrorUsed'; from: number } // the bounced pass came from this player
  | { t: 'antidoteUsed'; held: boolean } // whether the drinker held a curse
  | { t: 'carrierSaved' } // a curse burned out on this carrier; the protection is spent
  | { t: 'prediction'; target: number; correct: boolean }
  | { t: 'rejected'; action: Action['t']; reason: string };

export interface PublicEpochLog {
  epoch: number;
  eliminated: number[];
  explosions: number; // fatal explosions only
  cursesActive: number;
  survivors: number;
  passesUsed: number;
  accusations: number;
  event: ActiveEvent | null;
  upcomingEvent: ActiveEvent | null;
  darkness: boolean;
  nextRiskList: number[] | null;
  ended: boolean;
  winner: number | null;
}

export interface EpochResult {
  state: RoundState;
  publicLog: PublicEpochLog;
  privateNotes: Record<number, PrivateNote[]>;
}
