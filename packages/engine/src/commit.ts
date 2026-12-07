import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { canonicalJson, feltHash } from './hash.ts';
import type { Action, RoundState } from './types.ts';

// Per-epoch salt, derived from Fate's per-round secret. The secret is
// published at the end of the round so anyone can recompute every commitment.
export function epochSalt(roundSecret: string, roundId: string, epoch: number): string {
  return bytesToHex(hmac(sha256, utf8ToBytes(roundSecret), utf8ToBytes(`${roundId}|${epoch}`)));
}

// Posted on-chain at start_round, before the setup block exists. Every
// secret draw mixes in the round secret, so this pins it down in advance.
export function secretCommitment(roundSecret: string): string {
  return feltHash('curse-secret-v1', roundSecret);
}

// Hash of the player list in join order, posted at start_round.
export function playersHash(players: readonly string[]): string {
  return feltHash('players', players);
}

// Commitment to the full secret state at the start of an epoch.
export function stateCommitment(s: RoundState, salt: string): string {
  return feltHash('curse-state-v1', salt, s);
}

// Commitment to the batch of actions resolved at the end of an epoch.
// Posted on-chain BEFORE the epoch randomness exists.
export function actionsCommitment(roundId: string, epoch: number, actions: readonly Action[]): string {
  return feltHash('curse-actions-v1', roundId, epoch, actions);
}

// Hash of a single signed action, used in receipts.
export function actionHash(roundId: string, epoch: number, action: Action): string {
  return feltHash('curse-action-v1', roundId, epoch, action);
}

export function bundleHash(bundle: unknown): string {
  return feltHash('curse-bundle-v1', canonicalJson(bundle));
}
