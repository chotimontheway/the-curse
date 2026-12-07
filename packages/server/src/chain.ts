// The chain adapter hides whether we talk to the real Starknet contract or
// to an in-memory stand-in used for local play and tests.

export type RoundStatus = 'open' | 'starting' | 'playing' | 'result' | 'frozen' | 'cancelled';

export interface ChainRound {
  id: string;
  status: RoundStatus;
  startTime: number; // unix seconds
  players: string[]; // in join order
  pool: bigint; // token smallest unit
  minPlayers: number;
  maxPlayers: number;
  openTime: number; // unix seconds, 0 until the round opens
  openEpoch: number;
  committed: boolean; // the open epoch's batch is committed: the shop is shut
  gameOver: boolean;
  purchaseCount: number; // Purchased + AntidoteWon events so far
  lastProgress: number;
  finalizeAfter: number;
  antidoteSettled: boolean;
  antidoteVoid: boolean;
  antidoteWinner: string | null;
}

export type PurchaseKind = 'pass' | 'lantern' | 'charm' | 'mirror' | 'smoke' | 'antidote';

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

export interface Prices {
  passes: bigint; // cost of the next 1
  lantern: bigint;
  charm: bigint;
  mirror: bigint;
  smoke: bigint;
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

export interface ChainAdapter {
  readonly mode: 'local' | 'starknet';
  readonly chainId: string;
  readonly timing: ChainTiming;
  listRoundIds(): Promise<string[]>;
  getRound(id: string, maxAgeMs?: number): Promise<ChainRound>;
  createRound(startTime: number): Promise<string>;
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
  now(): Promise<number>; // chain time, unix seconds
  // Indexing
  purchasesSince(id: string, seen: Set<string>): Promise<Purchase[]>;
  prices(id: string, player: string): Promise<Prices>;
  playerChain(id: string, player: string): Promise<PlayerChain>;
}
