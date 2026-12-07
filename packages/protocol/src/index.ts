import { ec, hash, shortString, typedData, num, encode } from 'starknet';
import type { RpcProvider, TypedData } from 'starknet';

// Players sign ONE wallet message per round that authorizes a browser-held
// session key. Every game action is then signed by that session key, so the
// game needs no wallet popup per move.

export function sessionTypedData(chainId: string, roundId: string, sessionKey: string, expires: number): TypedData {
  return {
    domain: { name: 'The Curse', version: '1', chainId, revision: '1' },
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      Session: [
        { name: 'round', type: 'u128' },
        { name: 'session_key', type: 'felt' },
        { name: 'expires', type: 'u128' },
      ],
    },
    primaryType: 'Session',
    message: { round: roundId, session_key: sessionKey, expires: String(expires) },
  };
}

const ACTION_TAG = shortString.encodeShortString('curse-action');
const READ_TAG = shortString.encodeShortString('curse-read');
const RECEIPT_TAG = shortString.encodeShortString('curse-receipt');

export function actionMessageHash(roundId: string, epoch: number, nonce: number, actionHashFelt: string): string {
  return hash.computePoseidonHashOnElements([ACTION_TAG, roundId, epoch, nonce, actionHashFelt]);
}

export function readMessageHash(roundId: string, ts: number): string {
  return hash.computePoseidonHashOnElements([READ_TAG, roundId, ts]);
}

export function receiptMessageHash(roundId: string, epoch: number, actionHashFelt: string): string {
  return hash.computePoseidonHashOnElements([RECEIPT_TAG, roundId, epoch, actionHashFelt]);
}

export type Sig = [string, string];

export function signHash(msgHash: string, privateKey: string): Sig {
  const s = ec.starkCurve.sign(msgHash, privateKey);
  return [num.toHex(s.r), num.toHex(s.s)];
}

// Session keys are identified by their full compressed public key (hex).
export function verifyWithPublicKey(msgHash: string, sig: Sig, publicKeyHex: string): boolean {
  try {
    const signature = new ec.starkCurve.Signature(BigInt(sig[0]), BigInt(sig[1]));
    return ec.starkCurve.verify(signature, msgHash, publicKeyHex);
  } catch {
    return false;
  }
}

export function publicKeyOf(privateKey: string): string {
  return encode.buf2hex(ec.starkCurve.getPublicKey(privateKey, true));
}

export function starkKeyOf(publicKeyHex: string): string {
  // compressed key = 1 prefix byte + 32-byte x coordinate; the Stark key is x
  const clean = publicKeyHex.replace(/^0x/, '');
  return num.toHex(BigInt('0x' + clean.slice(2)));
}

export interface SessionGrant {
  player: string;
  sessionPublicKey: string; // compressed hex
  expires: number;
  signature: string[];
  walletPublicKey?: string; // local mode only: compressed key of the dev wallet
}

// Verifies the wallet signature that authorizes a session key.
// Local mode: the "wallet" is a dev key and the address is its Stark key.
// Starknet mode: the account contract checks the signature (is_valid_signature).
export async function verifySessionGrant(
  grant: SessionGrant,
  roundId: string,
  chainId: string,
  provider: RpcProvider | null,
): Promise<boolean> {
  if (grant.expires * 1000 < Date.now()) return false;
  const sessionKey = starkKeyOf(grant.sessionPublicKey);
  const td = sessionTypedData(chainId, roundId, sessionKey, grant.expires);
  if (!provider) {
    if (!grant.walletPublicKey) return false;
    if (BigInt(starkKeyOf(grant.walletPublicKey)) !== BigInt(grant.player)) return false;
    const msgHash = typedData.getMessageHash(td, grant.player);
    return verifyWithPublicKey(msgHash, grant.signature as Sig, grant.walletPublicKey);
  }
  try {
    return await provider.verifyMessageInStarknet(td, grant.signature, grant.player);
  } catch {
    return false;
  }
}

export function normalizeAddress(a: string): string {
  return num.toHex(BigInt(a));
}
