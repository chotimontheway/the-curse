import type { Action, PublicEpochLog, PrivateNote, GameConfig, PublicView, PrivateView } from '@curse/engine';

export type Phase = 'lobby' | 'starting' | 'open' | 'resolving' | 'finishing' | 'ended' | 'cancelled';

export interface Info {
  mode: 'local' | 'starknet';
  chainId: string;
  epochMs: number;
  rpcUrl?: string | null;
  fateReceiptPublicKey: string;
  gameAddress: string | null;
  tokenAddress: string | null;
  explorer: string;
  houseAddresses?: string[];
  // The contract owner and Fate (starknet mode; null or missing in local mode).
  // Rooms they create seat nobody, and the live room caps do not bind them.
  owner?: string | null;
  fate?: string | null;
  timing: { challengeSeconds: number; cancelGrace: number; stallTimeout: number; antidoteCommitStart: number; antidoteCommitEnd: number; antidoteRevealEnd: number };
  // The base engine config: caps, epochs, free passes and price bps. Its
  // entryFee, minPlayers and maxPlayers are NOT the truth for any one room.
  config: GameConfig;
  // What a creator may choose for a new room, and how many rooms are in play.
  rooms?: RoomBounds;
  // Newer servers only; every one of these may be missing.
  testnet?: boolean;
  playerRooms?: boolean; // false: only the operator opens rooms
  startWhenFull?: boolean; // a full room starts before its start time
  // Rounds whose treasury share the server will not claim soon, and Antidote
  // forfeits waiting the same way: the owner page claims them with its next room.
  treasuryPending?: string[];
  forfeitsPending?: boolean;
}

// GET /api/health: Fate's gas balance and the time of the last epoch.
export interface Health {
  ok: boolean;
  chainId: string;
  fateLow: boolean;
  fateWarn: boolean;
  fateStrk: string | null;
  lastEpochAt: number | null;
}

export function chainName(chainId: string): string {
  return chainId === 'SN_MAIN' ? 'Starknet Mainnet' : chainId === 'SN_SEPOLIA' ? 'Starknet Sepolia' : `Starknet (${chainId})`;
}

export function isTestnet(info: Info): boolean {
  return info.testnet ?? info.chainId !== 'SN_MAIN';
}

// May players open rooms? Older servers do not say: then a room cap of 0 means no.
export function playerRoomsOpen(info: Info, rooms: RoomBounds | null): boolean {
  return info.playerRooms ?? (rooms ? rooms.maxLiveRounds > 0 : true);
}

export function fmtLocalTime(sec: number): string {
  return new Date(sec * 1000).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// The same moment in UTC, the time the contract uses: "Sat, Dec 12, 13:00 UTC".
export function fmtUtcTime(sec: number): string {
  return `${new Date(sec * 1000).toLocaleString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} UTC`;
}

export function explorerUrl(info: Info, kind: 'tx' | 'contract', value: string): string {
  const base = (info.explorer || (info.chainId === 'SN_MAIN' ? 'https://voyager.online' : 'https://sepolia.voyager.online')).replace(/\/+$/, '');
  return `${base}/${kind}/${value}`;
}

export interface RoomBounds {
  minEntryFee: string; // wei
  maxEntryFee: string; // wei
  minPlayersFloor: number;
  maxPlayersCap: number;
  maxLiveRounds: number;
  maxLobbyLead: number; // seconds
  liveRounds: number;
}

export interface RoundListItem {
  id: string;
  phase: Phase;
  players: number;
  minPlayers: number;
  maxPlayers: number;
  startTime: number;
  pool: string;
  survivors: number | null;
  epoch: number | null;
  entryFee: string; // wei, this room's own fee
  creator: string;
  seated?: string[]; // gathering rooms only: the wallets already seated
}

export interface PublicSnapshot {
  roundId: string;
  phase: Phase;
  epochEndsAt: number;
  epochMs: number;
  chain: {
    status: string;
    startTime: number;
    players: string[];
    pool: string;
    minPlayers: number;
    maxPlayers: number;
    openTime: number;
    lastProgress: number;
    finalizeAfter: number;
    gameOver: boolean;
    antidoteSettled: boolean;
    antidoteVoid: boolean;
    antidoteWinner: string | null;
    entryFee: string; // wei, this room's own fee
    creator: string;
  } | null;
  game: PublicView | null;
  lastLogs: PublicEpochLog[];
  pendingActions: number;
  result: { ranking: number[]; amounts: string[]; treasury: string; pool: string; bundleHash: string } | null;
  stateHash: string | null;
}

export interface Receipt {
  roundId: string;
  epoch: number;
  action: Action;
  actionHash: string;
  fateSig: [string, string];
}

// Cost of the next one of each kind, in wei, Night Market included.
export interface Prices {
  passes?: string;
  pass?: string; // accepted as an alias of passes
  lantern: string;
  charm: string;
  mirror: string;
}

export const passQuote = (p: Prices | null | undefined): string | undefined => p?.passes ?? p?.pass;

export interface PrivateSnapshot {
  index: number;
  view: PrivateView | null;
  pending: Action[];
  notes: { epoch: number; note: PrivateNote }[];
  receipts: Receipt[];
  payout: string | null;
  prices: Prices | null;
  onchain: {
    paid: string;
    payout: string;
    claimed: boolean;
    antidoteCommitted: boolean;
    antidoteBidHash: string;
    antidoteDeposit: string;
    antidoteBid: string;
    antidoteWithdrawn: boolean;
    charmsBought?: number;
    mirrorsBought?: number;
  } | null;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  info: () => call<Info>('/api/info'),
  health: () => call<Health>('/api/health'),
  rounds: () => call<RoundListItem[]>('/api/rounds'),
  round: (id: string) => call<PublicSnapshot>(`/api/rounds/${id}`),
  bundle: (id: string) => call<unknown>(`/api/rounds/${id}/bundle`),
  session: (id: string, body: unknown) => call<{ ok: true }>(`/api/rounds/${id}/session`, body),
  me: (id: string, body: unknown) => call<PrivateSnapshot>(`/api/rounds/${id}/me`, body),
  action: (id: string, body: unknown) => call<{ receipt: Receipt; lantern?: { target: number; holds: boolean } }>(`/api/rounds/${id}/action`, body),
  devJoin: (roundId: string, player: string) => call<{ index: number }>('/api/dev/join', { roundId, player }),
  devBuy: (body: unknown) => call<unknown>('/api/dev/buy', body),
  devAntidote: (body: unknown) => call<unknown>('/api/dev/antidote', body),
  devCreateRoom: (body: { player: string; entryFee: string; minPlayers: number; maxPlayers: number; startInSeconds?: number }) => call<{ roundId: string | number }>('/api/dev/create-room', body),
};

// Live public snapshots of one round. A failed or dropped stream (for example a
// 404 while the server has not picked up a room created a moment ago) is
// reopened after a short, growing delay until the returned function is called.
export function streamRound(id: string, onSnap: (s: PublicSnapshot) => void): () => void {
  let es: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let delay = 1000;
  const open = () => {
    if (closed) return;
    es = new EventSource(`/api/rounds/${id}/stream`);
    es.addEventListener('public', (ev) => {
      delay = 1000;
      onSnap(JSON.parse((ev as MessageEvent).data));
    });
    es.onerror = () => {
      es?.close();
      es = null;
      if (closed) return;
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 10_000);
    };
  };
  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    es?.close();
  };
}

// True when the address is the contract owner or Fate: they create rooms
// without a seat and are exempt from the live room caps.
export function isHouseCreator(info: Info, address: string | null | undefined): boolean {
  if (!address) return false;
  try {
    const a = BigInt(address);
    return [info.owner, info.fate].some((x) => !!x && BigInt(x) === a);
  } catch {
    return false;
  }
}

// Wait until the server knows a round (its runner exists), up to timeoutMs.
// Returns false on timeout.
export async function waitForRound(id: string, timeoutMs = 30_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      await api.round(id);
      return true;
    } catch {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// Plain words for the contract's room-creation revert reasons. Wallets show
// them as text or as hex short strings, so both forms are matched.
const CREATE_REVERTS: [string, string][] = [
  ['you already have a live room', 'You already have a live room. Each wallet may run one room at a time: open it from the lobby, or create another once it ends or is cancelled.'],
  ['too many live rounds', 'Every room slot is in play right now. A slot frees up when a round ends; join a gathering room meanwhile.'],
];
const shortHex = (t: string) => '0x' + [...t].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
export function friendlyCreateError(msg: string): string {
  const low = msg.toLowerCase();
  for (const [reason, text] of CREATE_REVERTS) if (low.includes(reason) || low.includes(shortHex(reason))) return text;
  return msg;
}

export const STRK = 10n ** 18n;
export function fmtStrk(wei: string | bigint | null | undefined, digits = 2): string {
  if (wei === null || wei === undefined) return '0';
  const v = BigInt(wei);
  const whole = v / STRK;
  const frac = Number(v % STRK) / 1e18;
  const n = Number(whole) + frac;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

// Exact STRK decimal string to wei. Throws on anything that is not a plain
// non-negative decimal with at most 18 fraction digits.
export function parseStrk(s: string): bigint {
  const t = s.trim();
  const m = t.match(/^(\d*)(?:\.(\d{0,18}))?$/);
  if (!t || !m || (m[1] === '' && !m[2])) throw new Error('not a STRK amount');
  return BigInt(m[1] || '0') * STRK + BigInt((m[2] ?? '').padEnd(18, '0') || '0');
}

// Wei to an exact STRK decimal string with no trailing zeros ("2.5", "10").
export function weiToStrk(wei: string | bigint): string {
  const v = BigInt(wei);
  const whole = v / STRK;
  const frac = (v % STRK).toString().padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// The words after "Every": "minute", "10 minutes", "90 seconds".
export function fmtEvery(ms: number): string {
  const [n, unit] = ms >= 60_000 && ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [Math.max(1, Math.round(ms / 1000)), 'second'];
  return n === 1 ? unit : `${n} ${unit}s`;
}

// "3d 4h", "2h 05m", "12m 30s", "40s" from seconds.
export function fmtSeconds(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const d = Math.floor(s / 86400);
  if (d > 0) return `${d}d ${Math.floor((s % 86400) / 3600)}h`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}
