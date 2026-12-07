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
  timing: { challengeSeconds: number; cancelGrace: number; stallTimeout: number; antidoteCommitStart: number; antidoteCommitEnd: number; antidoteRevealEnd: number };
  config: GameConfig;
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

export interface Prices {
  passes: string;
  lantern: string;
  charm: string;
  mirror: string;
  smoke: string;
}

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
  rounds: () => call<RoundListItem[]>('/api/rounds'),
  round: (id: string) => call<PublicSnapshot>(`/api/rounds/${id}`),
  bundle: (id: string) => call<unknown>(`/api/rounds/${id}/bundle`),
  session: (id: string, body: unknown) => call<{ ok: true }>(`/api/rounds/${id}/session`, body),
  me: (id: string, body: unknown) => call<PrivateSnapshot>(`/api/rounds/${id}/me`, body),
  action: (id: string, body: unknown) => call<{ receipt: Receipt; lantern?: { target: number; holds: boolean } }>(`/api/rounds/${id}/action`, body),
  devJoin: (roundId: string, player: string) => call<{ index: number }>('/api/dev/join', { roundId, player }),
  devBuy: (body: unknown) => call<unknown>('/api/dev/buy', body),
  devAntidote: (body: unknown) => call<unknown>('/api/dev/antidote', body),
  devNewRound: () => call<{ id: string }>('/api/dev/new-round', {}),
};

export function streamRound(id: string, onSnap: (s: PublicSnapshot) => void): () => void {
  const es = new EventSource(`/api/rounds/${id}/stream`);
  es.addEventListener('public', (ev) => onSnap(JSON.parse((ev as MessageEvent).data)));
  return () => es.close();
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

export function fmtEvery(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;
}

// "2h 05m", "12m 30s", "40s" from seconds.
export function fmtSeconds(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}
