import { stark, typedData, hash, cairo, CallData, RpcProvider, WalletAccount, num, shortString } from 'starknet';
import type { TypedData } from 'starknet';
import { sessionTypedData, signHash, publicKeyOf, starkKeyOf, readMessageHash, actionMessageHash } from '@curse/protocol';
import { actionHash } from '@curse/engine';
import type { Action } from '@curse/engine';
import { api, parseStrk, isHouseCreator, chainName, explorerUrl } from './api.ts';
import type { Info } from './api.ts';

export type BuyKind = 'pass' | 'lantern' | 'charm' | 'mirror';

// A new room. The creator joins it automatically and pays its entry fee, unless
// it is the contract owner or Fate: they create rooms without a seat.
export interface CreateRoomParams {
  entryFee: string; // STRK, exact decimal string
  minPlayers: number;
  maxPlayers: number;
  startInSeconds: number; // the room cannot start before this, even when full
}

// A room the owner opens at a set time (the owner page). claimRounds and
// claimForfeits ride along in the same transaction: claim_treasury for each of
// those rounds and claim_forfeits, all paid to the treasury.
export interface OwnerRoomParams {
  startTime: number; // unix seconds
  entryFee: string; // STRK, exact decimal string
  minPlayers: number;
  maxPlayers: number;
  claimRounds: string[];
  claimForfeits: boolean;
}

export interface Wallet {
  kind: 'dev' | 'starknet';
  address: string;
  label: string;
  signTypedData(td: TypedData): Promise<string[]>;
  walletPublicKey?: string;
  join(roundId: string, feeWei: string): Promise<void>;
  createRoom(p: CreateRoomParams): Promise<string>;
  buy(roundId: string, kind: BuyKind, qty: number): Promise<void>;
  antidoteBid(roundId: string, bidStrk: number, depositStrk: number): Promise<void>;
  antidoteReveal?(roundId: string, bidHash: string): Promise<void>;
  antidoteWithdraw?(roundId: string): Promise<void>;
  claim?(roundId: string): Promise<void>;
  claimRefund?(roundId: string): Promise<void>;
  cancelRound?(roundId: string): Promise<void>;
  openRoomAt?(p: OwnerRoomParams): Promise<string>;
}

// ---------- dev wallet (local mode) ----------

const DEV_KEY = 'curse.devWallet';

export function devWallet(): Wallet {
  let priv = localStorage.getItem(DEV_KEY);
  if (!priv) {
    priv = stark.randomAddress();
    localStorage.setItem(DEV_KEY, priv);
  }
  const pub = publicKeyOf(priv);
  const address = starkKeyOf(pub);
  const w: Wallet = {
    kind: 'dev',
    address,
    label: 'Dev wallet',
    walletPublicKey: pub,
    async signTypedData(td) {
      return signHash(typedData.getMessageHash(td, address), priv!);
    },
    async join(roundId) {
      await api.devJoin(roundId, address);
    },
    async createRoom(p) {
      const out = await api.devCreateRoom({ player: address, entryFee: p.entryFee, minPlayers: p.minPlayers, maxPlayers: p.maxPlayers, startInSeconds: p.startInSeconds });
      return String(out.roundId);
    },
    async buy(roundId, kind, qty) {
      await api.devBuy({ roundId, kind, qty, ...readAuth(roundId, address) });
    },
    async antidoteBid(roundId, bid) {
      await api.devAntidote({ roundId, amount: bid, ...readAuth(roundId, address) });
    },
  };
  return w;
}

export function resetDevWallet(): void {
  localStorage.removeItem(DEV_KEY);
}

// ---------- Starknet wallet (Ready, Braavos, Xverse...) ----------

// Must match the contract's buy_item / item_price ids and the server's KIND map.
const ITEM_ID: Record<'charm' | 'mirror', number> = { charm: 1, mirror: 2 };
const toWei = (strk: number) => BigInt(Math.round(strk * 1000)) * 10n ** 15n;
// How long to wait for a sent transaction before giving up with a message.
const TX_WAIT_MS = 3 * 60_000;
const shortTx = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}...${h.slice(-6)}` : h);

// Sealed Antidote bids live only in this browser until revealed. Every bid
// ever made is kept, so a second attempt can never erase the one on-chain.
interface SavedBid {
  bid: string;
  salt: string;
  hash: string;
}
const bidsKey = (roundId: string, addr: string) => `curse.antidote.${roundId}.${addr}`;
function savedBids(roundId: string, addr: string): SavedBid[] {
  try {
    const v = JSON.parse(localStorage.getItem(bidsKey(roundId, addr)) ?? '[]');
    return Array.isArray(v) ? v : [v];
  } catch {
    return [];
  }
}

export async function starknetWallet(info: Info, rpcUrl: string): Promise<Wallet> {
  const { connect } = await import('@starknet-io/get-starknet');
  const provider = new RpcProvider({ nodeUrl: rpcUrl });
  const swo = await connect({ modalMode: 'alwaysAsk', modalTheme: 'dark' });
  if (!swo) throw new Error('no wallet selected');
  // get-starknet and starknet.js ship different copies of the wallet types; the runtime object is the same.
  const account = await WalletAccount.connect(provider, swo as never);
  const game = info.gameAddress!;
  const token = info.tokenAddress!;
  // Asked of the wallet before every signature and transaction: a wallet on
  // another network must never sign or send anything for this game.
  const checkNetwork = async () => {
    let id: string;
    try {
      id = String(await swo.request({ type: 'wallet_requestChainId' }));
    } catch {
      throw new Error(`Could not read your wallet's network. Make sure it is set to ${chainName(info.chainId)} and try again.`);
    }
    let walletChain = id;
    try {
      if (/^0x[0-9a-f]+$/i.test(id)) walletChain = shortString.decodeShortString(id);
    } catch {
      /* keep the raw id */
    }
    if (walletChain !== info.chainId) throw new Error(`Your wallet is on another network. Switch it to ${chainName(info.chainId)} and try again. Nothing was sent.`);
  };
  const approve = (amount: bigint) => ({ contractAddress: token, entrypoint: 'approve', calldata: CallData.compile({ spender: game, amount: cairo.uint256(amount) }) });
  const run = async (calls: { contractAddress: string; entrypoint: string; calldata: unknown }[]): Promise<TxReceipt> => {
    await checkNetwork();
    const { transaction_hash } = await account.execute(calls as never);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Transaction ${shortTx(transaction_hash)} is still pending after ${TX_WAIT_MS / 60_000} minutes. It may still go through: check it on the explorer and do not send it again until it shows there. ${explorerUrl(info, 'tx', transaction_hash)}`)), TX_WAIT_MS);
    });
    const receipt = (await Promise.race([provider.waitForTransaction(transaction_hash), timeout]).finally(() => clearTimeout(timer))) as unknown as TxReceipt;
    if (receipt.execution_status && receipt.execution_status !== 'SUCCEEDED') {
      // Cairo revert reasons carry the short string from the assert, for example 'epoch resolving, retry'.
      const m = (receipt.revert_reason ?? '').match(/'([^']{3,40})'/);
      throw new Error(`transaction reverted${m ? `: ${m[1]}` : ''}`);
    }
    return receipt;
  };
  const address = num.toHex(BigInt(account.address));
  const ROUND_CREATED = BigInt(hash.getSelectorFromName('RoundCreated'));
  const sameAddr = (a: string | undefined, b: string) => {
    try {
      return a !== undefined && BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  };
  const createCall = (startTime: number, fee: bigint, minPlayers: number, maxPlayers: number) => ({
    contractAddress: game,
    entrypoint: 'create_round',
    calldata: CallData.compile({ start_time: startTime, entry_fee: cairo.uint256(fee), min_players: minPlayers, max_players: maxPlayers }),
  });
  // The new round id from the receipt's RoundCreated event, else from the server's list.
  const createdRoundId = async (receipt: TxReceipt, before: number): Promise<string> => {
    // RoundCreated: keys [selector, round], data [start_time, creator, fee.low, fee.high, min, max].
    for (const ev of receipt.events ?? []) {
      if (!sameAddr(ev.from_address, game) || !ev.keys?.length || BigInt(ev.keys[0]) !== ROUND_CREATED || ev.keys.length < 2) continue;
      if (ev.data && ev.data.length >= 2 && !sameAddr(ev.data[1], address)) continue;
      return BigInt(ev.keys[1]).toString();
    }
    // Fallback: the server's list, newest room created by this wallet.
    for (let i = 0; i < 15; i++) {
      const mine = (await api.rounds().catch(() => [])).filter((r) => sameAddr(r.creator, address) && r.phase === 'lobby' && r.startTime >= Math.floor(before / 1000));
      if (mine.length) return mine.sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)))[0].id;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error('the room was created, but its number is not known yet: find it in the lobby');
  };
  return {
    kind: 'starknet',
    address,
    label: swo.name,
    async signTypedData(td) {
      await checkNetwork();
      const sig = (await account.signMessage(td)) as unknown;
      if (Array.isArray(sig)) return sig.map((x) => num.toHex(x));
      const rs = sig as { r: bigint; s: bigint };
      return [num.toHex(rs.r), num.toHex(rs.s)];
    },
    async join(roundId, feeWei) {
      // Every room has its own fee; approve exactly that, in wei from the server.
      const fee = BigInt(feeWei);
      if (!(fee > 0n)) throw new Error('unknown entry fee for this room');
      await run([approve(fee), { contractAddress: game, entrypoint: 'join', calldata: CallData.compile({ round: roundId }) }]);
    },
    async createRoom(p) {
      const fee = parseStrk(p.entryFee);
      // The contract wants now <= start_time <= now + max_lobby_lead, judged at the
      // block that runs the transaction, so keep a margin on both sides.
      const lead = info.rooms?.maxLobbyLead ?? 6 * 3600;
      const delay = Math.max(60, Math.min(p.startInSeconds, lead - 120));
      const startTime = Math.floor(Date.now() / 1000) + delay;
      const before = Date.now();
      const create = createCall(startTime, fee, p.minPlayers, p.maxPlayers);
      // The owner and Fate take no seat and pay no fee: no approval for them.
      const receipt = await run(isHouseCreator(info, address) ? [create] : [approve(fee), create]);
      return createdRoundId(receipt, before);
    },
    async openRoomAt(p) {
      if (!isHouseCreator(info, address)) throw new Error('Only the contract owner can open rooms from this page.');
      const before = Date.now();
      const calls = [
        ...p.claimRounds.map((id) => ({ contractAddress: game, entrypoint: 'claim_treasury', calldata: CallData.compile({ round: id }) })),
        ...(p.claimForfeits ? [{ contractAddress: game, entrypoint: 'claim_forfeits', calldata: [] }] : []),
        createCall(p.startTime, parseStrk(p.entryFee), p.minPlayers, p.maxPlayers),
      ];
      return createdRoundId(await run(calls), before);
    },
    async buy(roundId, kind, qty) {
      // Read the price from the contract right before buying: it depends on the
      // room's fee and on what you already bought, and halves during a Night Market.
      const view = kind === 'pass' ? ['pass_price', [roundId, address, qty]] : kind === 'lantern' ? ['lantern_price', [roundId, address, qty]] : ['item_price', [roundId, address, ITEM_ID[kind], qty]];
      const out = await provider.callContract({ contractAddress: game, entrypoint: view[0] as string, calldata: (view[1] as (string | number)[]).map((x) => num.toHex(x)) });
      const cost = BigInt(out[0]) + (BigInt(out[1]) << 128n);
      const call =
        kind === 'pass'
          ? { contractAddress: game, entrypoint: 'buy_passes', calldata: CallData.compile({ round: roundId, qty }) }
          : kind === 'lantern'
            ? { contractAddress: game, entrypoint: 'buy_lanterns', calldata: CallData.compile({ round: roundId, qty }) }
            : { contractAddress: game, entrypoint: 'buy_item', calldata: CallData.compile({ round: roundId, item: ITEM_ID[kind], qty }) };
      await run([approve(cost), call]);
    },
    async antidoteBid(roundId, bidStrk, depositStrk) {
      const bid = toWei(bidStrk);
      const deposit = toWei(depositStrk);
      if (!(bid > 0n) || deposit < bid) throw new Error('the deposit must cover the bid');
      const salt = stark.randomAddress();
      const u = cairo.uint256(bid);
      const h = num.toHex(hash.computePoseidonHashOnElements([u.low, u.high, salt, address]));
      // Saved before sending, so a bid that lands while the page closes can still be revealed.
      localStorage.setItem(bidsKey(roundId, address), JSON.stringify([...savedBids(roundId, address), { bid: bid.toString(), salt, hash: h }]));
      await run([approve(deposit), { contractAddress: game, entrypoint: 'antidote_commit', calldata: CallData.compile({ round: roundId, bid_hash: h, deposit: cairo.uint256(deposit) }) }]);
    },
    async antidoteReveal(roundId, bidHash) {
      const mine = savedBids(roundId, address).find((b) => BigInt(b.hash) === BigInt(bidHash));
      if (!mine) throw new Error('the sealed bid is not saved in this browser');
      await run([{ contractAddress: game, entrypoint: 'antidote_reveal', calldata: CallData.compile({ round: roundId, bid: cairo.uint256(BigInt(mine.bid)), salt: mine.salt }) }]);
    },
    async antidoteWithdraw(roundId) {
      await run([{ contractAddress: game, entrypoint: 'antidote_withdraw', calldata: CallData.compile({ round: roundId }) }]);
    },
    async claim(roundId) {
      await run([{ contractAddress: game, entrypoint: 'claim', calldata: CallData.compile({ round: roundId }) }]);
    },
    async claimRefund(roundId) {
      await run([{ contractAddress: game, entrypoint: 'claim_refund', calldata: CallData.compile({ round: roundId }) }]);
    },
    async cancelRound(roundId) {
      await run([{ contractAddress: game, entrypoint: 'cancel_round', calldata: CallData.compile({ round: roundId }) }]);
    },
  };
}

interface TxReceipt {
  execution_status?: string;
  revert_reason?: string;
  events?: { from_address?: string; keys?: string[]; data?: string[] }[];
}

// ---------- session keys ----------

interface StoredSession {
  priv: string;
  pub: string;
  expires: number;
  registered: boolean;
}

const sessKey = (roundId: string, addr: string) => `curse.session.${roundId}.${addr}`;

function loadSession(roundId: string, addr: string): StoredSession | null {
  try {
    const s = JSON.parse(localStorage.getItem(sessKey(roundId, addr)) ?? 'null') as StoredSession | null;
    if (s && s.expires * 1000 > Date.now() + 60_000) return s;
  } catch {
    /* ignore */
  }
  return null;
}

export function clearSession(roundId: string, addr: string): void {
  localStorage.removeItem(sessKey(roundId, addr));
}

export function hasSession(roundId: string, addr: string): boolean {
  return !!loadSession(roundId, addr)?.registered;
}

export async function ensureSession(info: Info, roundId: string, w: Wallet): Promise<void> {
  const existing = loadSession(roundId, w.address);
  if (existing?.registered) return;
  const priv = existing?.priv ?? stark.randomAddress();
  const pub = publicKeyOf(priv);
  const expires = Math.floor(Date.now() / 1000) + 4 * 24 * 3600;
  const td = sessionTypedData(info.chainId, roundId, starkKeyOf(pub), expires);
  const signature = await w.signTypedData(td);
  await api.session(roundId, { player: w.address, sessionPublicKey: pub, expires, signature, walletPublicKey: w.walletPublicKey });
  localStorage.setItem(sessKey(roundId, w.address), JSON.stringify({ priv, pub, expires, registered: true } satisfies StoredSession));
}

export function readAuth(roundId: string, addr: string) {
  const s = loadSession(roundId, addr);
  if (!s) throw new Error('sign in to this round first');
  const ts = Date.now();
  return { player: addr, ts, sig: signHash(readMessageHash(roundId, ts), s.priv) };
}

let lastNonce = 0;
export function signAction(roundId: string, addr: string, epoch: number, action: Action) {
  const s = loadSession(roundId, addr);
  if (!s) throw new Error('sign in to this round first');
  const nonce = Math.max(Date.now(), lastNonce + 1);
  lastNonce = nonce;
  const sig = signHash(actionMessageHash(roundId, epoch, nonce, actionHash(roundId, epoch, action)), s.priv);
  return { player: addr, epoch, nonce, action, sig };
}
