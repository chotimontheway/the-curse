import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { withConfig } from '@curse/engine';
import type { GameConfig } from '@curse/engine';
import { stark, RpcProvider } from 'starknet';
import { RoundRunner } from './runner.ts';
import { Store } from './store.ts';
import { LocalChain } from './local-chain.ts';
import { BotManager } from './bots.ts';
import { House, loadHouseWallets } from './house.ts';
import { createServer } from './http.ts';
import type { AppContext } from './http.ts';
import type { ChainAdapter } from './chain.ts';
import { publicKeyOf, normalizeAddress } from '@curse/protocol';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
loadDotEnv(path.join(root, '.env'));

const env = (k: string, d?: string) => process.env[k] ?? d;
const MODE = env('MODE', 'local') as 'local' | 'starknet';
const PORT = Number(env('PORT', '8820'));
const EPOCH_MS = Number(env('EPOCH_MS', MODE === 'local' ? '30000' : '600000'));

if (MODE === 'starknet' && (!env('MASTER_SECRET') || !env('FATE_RECEIPT_KEY'))) {
  throw new Error('MASTER_SECRET and FATE_RECEIPT_KEY must be set in .env for starknet mode');
}
const secrets = {
  master: env('MASTER_SECRET') ?? '0x' + randomBytes(31).toString('hex'),
  receipt: env('FATE_RECEIPT_KEY') ?? stark.randomAddress(),
};

// Optional engine overrides for test rounds, e.g. ENGINE_JSON={"fuseMinStart":1800,"fuseMaxStart":3600}.
// They travel in the reveal bundle's config, so the verifier replays with the same numbers.
const engineOverrides = (): Partial<GameConfig> => {
  const raw = env('ENGINE_JSON');
  if (!raw) return {};
  const o = JSON.parse(raw) as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) if (typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`ENGINE_JSON.${k} must be a number or boolean`);
  return o as Partial<GameConfig>;
};

// Small test rounds would start in Darkness with the default threshold of 10.
const darknessFor = (minPlayers: number, base: GameConfig) => Number(env('DARKNESS_AT', String(Math.min(base.darknessAt, Math.max(2, Math.floor(minPlayers / 2))))));

let chain: ChainAdapter;
let cfg: GameConfig;
let provider: RpcProvider | null = null;
let local: LocalChain | null = null;
let house: House | null = null;
let bots: BotManager | null = null;
if (MODE === 'local') {
  const minPlayers = Number(env('LOCAL_MIN_PLAYERS', '50'));
  cfg = withConfig({ minPlayers, maxPlayers: Number(env('LOCAL_MAX_PLAYERS', '80')) });
  cfg = withConfig({ ...cfg, darknessAt: darknessFor(minPlayers, cfg), ...engineOverrides() });
  // Local auction windows, in seconds after the round opens.
  const e = EPOCH_MS / 1000;
  local = new LocalChain(cfg, secrets.master, {
    challengeSeconds: 120,
    cancelGrace: 3600,
    stallTimeout: 3600,
    antidoteCommitStart: Math.round(20 * e),
    antidoteCommitEnd: Math.round(30 * e),
    antidoteRevealEnd: Math.round(34 * e),
  });
  chain = local;
  const lc = local;
  bots = new BotManager({ join: (id, a) => lc.join(id, a), buy: (id, a, k, q) => lc.buy(id, a, k, q) });
} else {
  const { StarknetChain } = await import('./starknet-chain.ts');
  provider = new RpcProvider({ nodeUrl: env('RPC_URL')! });
  const sc = new StarknetChain({
    provider,
    gameAddress: env('GAME_ADDRESS')!,
    fateAddress: env('FATE_ADDRESS')!,
    fatePrivateKey: env('FATE_PRIVATE_KEY')!,
    startBlock: Number(env('START_BLOCK', '0')) || undefined,
    log: (m) => console.log(`[chain] ${m}`),
  });
  const cc = await sc.init();
  const strk = (w: bigint) => Number(w / 10n ** 15n) / 1000;
  // The engine must use the contract's numbers, never its own defaults.
  cfg = withConfig({
    minPlayers: cc.minPlayers,
    maxPlayers: cc.maxPlayers,
    maxPassPurchases: cc.maxPassPurchases,
    maxLanterns: cc.maxLanterns,
    entryFee: strk(cc.entryFee),
    passBasePrice: strk(cc.passBase),
    lanternBasePrice: strk(cc.lanternBase),
    charmPrice: strk(cc.charmPrice),
    mirrorPrice: strk(cc.mirrorPrice),
    smokePrice: strk(cc.smokePrice),
  });
  cfg = withConfig({ ...cfg, darknessAt: darknessFor(cc.minPlayers, cfg), ...engineOverrides() });
  if (cc.treasuryBps !== cfg.payoutBps.treasury) throw new Error(`contract treasury_bps ${cc.treasuryBps} does not match the engine (${cfg.payoutBps.treasury})`);
  chain = sc;
  // Optional house players for a public demo (see house.ts).
  const wallets = env('HOUSE_FILL', '1') !== '0' ? loadHouseWallets(path.resolve(root, env('HOUSE_KEYS', 'data/house-players.json')!)) : [];
  if (wallets.length) {
    house = new House({
      provider,
      chain: sc,
      gameAddress: env('GAME_ADDRESS')!,
      tokenAddress: env('TOKEN_ADDRESS')!,
      entryFee: cc.entryFee,
      wallets,
      stateFile: path.resolve(root, 'data/house-state.json'),
      dailyRounds: Number(env('HOUSE_DAILY_ROUNDS', '3')),
      log: (m) => console.log(`[chain] ${m}`),
    });
    bots = new BotManager({});
    for (const a of house.addresses) bots.add(a);
    console.log(`[chain] ${wallets.length} house players, up to ${env('HOUSE_DAILY_ROUNDS', '3')} filled rounds a day`);
  }
  console.log(`[chain] ${sc.chainId}, game ${env('GAME_ADDRESS')}, ${cc.minPlayers} to ${cc.maxPlayers} players, darkness at ${cfg.darknessAt}`);
}

// Saved rounds belong to one deployment: a redeploy or another chain gets its own folder.
const scope = MODE === 'local' ? `LOCAL:${randomBytes(8).toString('hex')}` : `${chain.chainId}:${normalizeAddress(env('GAME_ADDRESS')!)}`;
const DATA_DIR = path.resolve(root, env('DATA_DIR', MODE === 'local' ? 'data/local' : `data/starknet/${chain.chainId}-${normalizeAddress(env('GAME_ADDRESS')!)}`)!);
const store = new Store(DATA_DIR);
if (MODE === 'local') store.clearRounds();

const runners = new Map<string, RoundRunner>();
const botPlan = new Map<string, { target: number; actedEpoch: number; delayMs: number }>();

function addRunner(id: string): RoundRunner {
  const r = new RoundRunner({
    roundId: id,
    chain,
    cfg,
    epochMs: EPOCH_MS,
    masterSecret: secrets.master,
    secretScope: scope,
    fateReceiptKey: secrets.receipt,
    store,
  });
  r.on('error', (err) => console.error(`[round ${id}]`, (err as Error).message));
  r.on('epoch', (log) => console.log(`[round ${id}] epoch ${log.epoch}: ${log.survivors} alive, ${log.eliminated.length} out, ${log.cursesActive} curses${log.ended ? `, WINNER #${log.winner}` : ''}`));
  runners.set(id, r);
  return r;
}

async function newLocalRound(): Promise<string> {
  const lobby = Number(env('LOBBY_SECONDS', '90'));
  const id = await chain.createRound(Math.floor(Date.now() / 1000) + lobby);
  addRunner(id);
  botPlan.set(id, { target: Number(env('LOCAL_BOTS', '59')), actedEpoch: -1, delayMs: 0 });
  console.log(`[local] round ${id} created, lobby ${lobby}s`);
  return id;
}

if (MODE === 'local') {
  await newLocalRound();
} else {
  for (const id of await chain.listRoundIds()) addRunner(id);
}

const webDist = path.join(root, 'apps/web/dist');
const ctx: AppContext = {
  chain,
  provider,
  runners,
  staticDir: fs.existsSync(webDist) ? webDist : null,
  info: {
    mode: MODE,
    chainId: chain.chainId,
    epochMs: EPOCH_MS,
    fateReceiptPublicKey: publicKeyOf(secrets.receipt),
    gameAddress: env('GAME_ADDRESS') ?? null,
    tokenAddress: env('TOKEN_ADDRESS') ?? null,
    explorer: env('EXPLORER_URL', 'https://sepolia.voyager.online'),
    // Browser-facing RPC. Never expose RPC_URL here: it may carry a private API key.
    rpcUrl: env('RPC_PUBLIC_URL') ?? null,
    timing: chain.timing,
    houseAddresses: house?.addresses ?? [],
    config: cfg,
  },
  dev: local
    ? {
        join: (roundId, player) => local!.join(roundId, player),
        buy: (roundId, player, kind, qty) => local!.buy(roundId, player, kind as 'pass', qty),
        antidote: (roundId, player, amount) => local!.bidAntidote(roundId, player, amount),
        newRound: newLocalRound,
      }
    : null,
};

createServer(ctx).listen(PORT, () => console.log(`The Curse (${MODE}) on http://localhost:${PORT}`));

// Main loop.
let lastAutoRound = 0;
let lastList = 0;
setInterval(async () => {
  if (MODE === 'starknet' && Date.now() - lastList > 30_000) {
    lastList = Date.now();
    for (const id of await chain.listRoundIds().catch(() => [])) if (!runners.has(id)) addRunner(id);
  }
  if (house) void house.tick(runners.values());
  for (const r of runners.values()) {
    void r.tick();
    if (house && !botPlan.has(r.roundId)) botPlan.set(r.roundId, { target: 0, actedEpoch: -1, delayMs: 0 });
    const plan = botPlan.get(r.roundId);
    if (!plan || !bots) continue;
    const info = r.chainInfo;
    if (info?.status === 'open' && info.players.length < plan.target) bots.join(r.roundId, 3);
    const s = r.state;
    if (r.phase === 'open' && s && plan.actedEpoch !== s.epoch) {
      if (plan.delayMs === 0) plan.delayMs = 2000 + Math.floor(Math.random() * EPOCH_MS * 0.4);
      if (Date.now() >= r.epochEndsAt - EPOCH_MS + plan.delayMs) {
        bots.act(r);
        plan.actedEpoch = s.epoch;
        plan.delayMs = 0;
      }
    }
  }
  if (MODE === 'starknet' && env('AUTO_ROUNDS', '1') !== '0' && Date.now() - lastAutoRound > 120_000) {
    const all = [...runners.values()];
    const busy = all.some((r) => ['lobby', 'starting', 'open', 'resolving', 'finishing'].includes(r.phase));
    if (!busy) {
      lastAutoRound = Date.now();
      const lobby = Number(env('LOBBY_SECONDS', '3600'));
      chain
        .createRound(Math.floor(Date.now() / 1000) + lobby)
        .then((id) => {
          addRunner(id);
          console.log(`[chain] round ${id} created, lobby ${lobby}s`);
        })
        .catch((e) => console.error('[chain] create_round failed:', (e as Error).message));
    }
  }
  if (MODE === 'local') {
    const all = [...runners.values()];
    const anyLobby = all.some((r) => r.phase === 'lobby');
    const playing = all.filter((r) => ['starting', 'open', 'resolving', 'finishing'].includes(r.phase)).length;
    if (!anyLobby && playing === 0) await newLocalRound();
  }
}, 1000);

process.on('SIGINT', () => {
  store.flushAll();
  process.exit(0);
});

function loadDotEnv(file: string) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
