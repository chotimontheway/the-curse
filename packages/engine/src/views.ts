import type { ActiveEvent, ItemKind, Role, RoundState } from './types.ts';

// What everybody may see. Never includes curse holders, fuses, passes,
// cards, items or roles.
export interface PublicView {
  roundId: string;
  epoch: number;
  ended: boolean;
  winner: number | null;
  startPlayers: number;
  survivors: number;
  cursesActive: number;
  darkness: boolean;
  event: ActiveEvent | null;
  upcomingEvent: ActiveEvent | null;
  riskList: number[] | null;
  riskHistory: (number[] | null)[];
  players: { index: number; addr: string; alive: boolean; eliminatedEpoch: number | null; riskStreak: number }[];
  eliminationOrder: number[];
}

export function publicView(s: RoundState): PublicView {
  return {
    roundId: s.roundId,
    epoch: s.epoch,
    ended: s.ended,
    winner: s.winner,
    startPlayers: s.startPlayers,
    survivors: s.players.filter((p) => p.alive).length,
    cursesActive: s.curses.length,
    darkness: s.darkness,
    event: s.event,
    upcomingEvent: s.upcomingEvent,
    riskList: s.riskList,
    riskHistory: s.riskHistory,
    players: s.players.map((p) => ({ index: p.index, addr: p.addr, alive: p.alive, eliminatedEpoch: p.eliminatedEpoch, riskStreak: p.riskStreak })),
    eliminationOrder: s.eliminationOrder,
  };
}

// What one player may see about themselves. Never says whether they hold a curse.
export interface PrivateView {
  index: number;
  alive: boolean;
  passes: number;
  passesBought: number;
  lanterns: number;
  lanternsBought: number;
  items: Record<ItemKind, number>;
  charmActive: boolean;
  mirrorArmedUntil: number | null;
  cards: number[];
  absenceN: number | null;
  hunterPoints: number;
  role: Role;
}

export function privateView(s: RoundState, index: number): PrivateView {
  const p = s.players[index];
  if (!p) throw new Error('unknown player');
  return {
    index,
    alive: p.alive,
    passes: p.passes,
    passesBought: p.passesBought,
    lanterns: p.lanterns,
    lanternsBought: p.lanternsBought,
    items: { ...p.items },
    charmActive: p.charmUntil >= s.epoch,
    mirrorArmedUntil: p.mirrorUntil >= s.epoch ? p.mirrorUntil : null,
    cards: p.cards,
    absenceN: p.absenceN,
    hunterPoints: p.hunterPoints,
    role: p.role,
  };
}
