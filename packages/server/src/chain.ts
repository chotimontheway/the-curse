// The chain adapter hides whether we talk to the real Starknet contract or
// to an in-memory stand-in used for local play and tests.

export type RoundStatus = 'open' | 'starting' | 'playing' | 'result' | 'frozen' | 'cancelled';

export interface ChainRound {
  id: string;
  status: RoundStatus;
  startTime: number; // unix seconds
  players: string[]; // in join order
  pool: bigint; // token smallest unit
  // The room, as created on-chain.
  entryFee: bigint; // wei
  minPlayers: number;
  maxPlayers: number;
  creator: string;
  openTime: number; // unix seconds, 0 until the round opens
  openEpoch: number;
  committed: boolean; // the open epoch's batch is committed: the shop is shut
  gameOver: boolean;
  purchaseCount: number; // Purchased + AntidoteWon events so far
  lastProgress: number;
  finalizeAfter: number;
  treasuryClaimed: boolean; // claim_treasury done (always false in local mode)
  antidoteSettled: boolean;
  antidoteVoid: boolean;
  antidoteWinner: string | null;
}

export type PurchaseKind = 'pass' | 'lantern' | 'charm' | 'mirror' | 'antidote';

export interface Purchase {
  ref: string; // `${roundId}:${seq}`, unique per round
  seq: number;
  epoch: number; // the epoch that was open when it landed
  roundId: string;
  player: string;
  index: number;
  kind: PurchaseKind;
  qty: number;
  cost: bigint;
}

// Cost of the next one of each kind in wei, Night Market included.
export interface Prices {
  passes: bigint;
  lantern: bigint;
  charm: bigint;
  mirror: bigint;
  charmsBought: number;
  mirrorsBought: number;
}

// What the contract knows about one player in one round.
export interface PlayerChain {
  paid: bigint;
  payout: bigint;
  claimed: boolean; // payout claimed, or refund claimed when cancelled
  antidoteCommitted: boolean;
  antidoteBidHash: string;
  antidoteDeposit: bigint;
  antidoteBid: bigint;
  antidoteWithdrawn: boolean;
  charmsBought: number;
  mirrorsBought: number;
}

// Seconds, from the contract config.
export interface ChainTiming {
  challengeSeconds: number;
  cancelGrace: number;
  stallTimeout: number;
  antidoteCommitStart: number; // after open_time
  antidoteCommitEnd: number;
  antidoteRevealEnd: number;
}

// What a creator may choose for a new room, and how many rooms are in play.
export interface RoomBounds {
  minEntryFee: bigint; // wei
  maxEntryFee: bigint; // wei
  minPlayersFloor: number;
  maxPlayersCap: number;
  maxLiveRounds: number;
  maxLobbyLead: number; // seconds
  liveRounds: number;
}

export interface ChainAdapter {
  readonly mode: 'local' | 'starknet';
  readonly chainId: string;
  readonly timing: ChainTiming;
  listRoundIds(): Promise<string[]>;
  getRound(id: string, maxAgeMs?: number): Promise<ChainRound>;
  // Fate creates a room without joining it. Returns the new round id.
  createRound(startTime: number, entryFee: bigint, minPlayers: number, maxPlayers: number): Promise<string>;
  // The bounds can change on-chain at any time (set_room_bounds): adapters
  // re-read them, together with timing.challengeSeconds, every so often.
  rooms(maxAgeMs?: number): Promise<RoomBounds>;
  // Fate's STRK balance in wei (one view call). Absent in local mode.
  fateBalance?(): Promise<bigint>;
  // Fate calls. Each returns once the transaction is accepted.
  startRound(id: string, playersHash: string, playerCount: number, secretCommit: string): Promise<void>;
  setupSeed(id: string): Promise<string>; // waits until the setup randomness is readable
  openRound(id: string, stateHash: string, riskList: number[]): Promise<void>;
  commitEpoch(id: string, epoch: number, actionsHash: string, purchaseCount: number): Promise<void>;
  epochRandomness(id: string, epoch: number): Promise<string>; // waits until readable
  finalizeEpoch(id: string, epoch: number, stateHash: string, riskList: number[], eliminated: number[], nightMarket: boolean, gameOver: boolean): Promise<void>;
  // Settles the Antidote auction if its reveal phase is over. Returns true once the chain says settled.
  settleAntidote(id: string): Promise<boolean>;
  submitResult(id: string, bundleHash: string, amounts: bigint[]): Promise<void>;
  cancelRound(id: string): Promise<void>;
  // Treasury calls (starknet only). Anyone may send them; the STRK always goes
  // to the treasury address in the contract config.
  claimTreasury?(id: string): Promise<void>;
  forfeits?(): Promise<bigint>; // Antidote forfeits waiting for claim_forfeits
  claimForfeits?(): Promise<void>;
  now(): Promise<number>; // chain time, unix seconds
  // Indexing
  purchasesSince(id: string, seen: Set<string>): Promise<Purchase[]>;
  prices(id: string, player: string): Promise<Prices>;
  playerChain(id: string, player: string): Promise<PlayerChain>;
}
