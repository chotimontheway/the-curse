import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { withConfig, engineProfile } from '@curse/engine';
import type { GameConfig, ProfileName } from '@curse/engine';
import { stark, shortString, RpcProvider } from 'starknet';
import { RoundRunner } from './runner.ts';
import { Store } from './store.ts';
import { LocalChain, localRules, LOCAL_FATE } from './local-chain.ts';
import { parseStrk, formatStrk, strkNumber } from './prices.ts';
import { BotManager } from './bots.ts';
import { House, loadHouseWallets } from './house.ts';
import { createServer } from './http.ts';
import type { AppContext } from './http.ts';
import type { ChainAdapter, ChainRound, RoomBounds } from './chain.ts';
import { publicKeyOf, normalizeAddress } from '@curse/protocol';
import { bootError, chainDefaults, MAINNET, stampConsole } from './boot.ts';
import { TreasuryKeeper } from './treasury.ts';

stampConsole();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
loadDotEnv(path.join(root, '.env'));

// An empty value counts as unset.
const env = (k: string, d?: string) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const MODE = env('MODE', 'local') as 'local' | 'starknet';
const PORT = Number(env('PORT', '8820'));
const EPOCH_MS = Number(env('EPOCH_MS', MODE === 'local' ? '30000' : '600000'));
if (!Number.isInteger(EPOCH_MS) || EPOCH_MS < 1000 || EPOCH_MS % 1000 !== 0) throw new Error('EPOCH_MS must be a whole number of seconds, in milliseconds');
// The engine clock always matches the real epoch length.
const EPOCH_SECONDS = EPOCH_MS / 1000;

if (MODE === 'starknet' && (!env('MASTER_SECRET') || !env('FATE_RECEIPT_KEY'))) {
  throw new Error('MASTER_SECRET and FATE_RECEIPT_KEY must be set in .env for starknet mode');
}
const secrets = {
  master: env('MASTER_SECRET') ?? '0x' + randomBytes(31).toString('hex'),
  receipt: env('FATE_RECEIPT_KEY') ?? stark.randomAddress(),
};

// Optional engine overrides, e.g. ENGINE_JSON={"curseDivisor":8}. They travel
// in the reveal bundle's config, so the verifier replays with the same numbers.
// epochSeconds always comes from EPOCH_MS and may not be overridden. The fuse
// keys belong to the profile (counted in epochs): a v1 value in seconds would
// make every fuse many times longer, so they are dropped with a warning.
const PROFILE_KEYS = ['fuseMinStart', 'fuseMaxStart', 'fuseFloor', 'splitAfterEpochs'] as const;
const engineOverrides = (): Partial<GameConfig> => {
  const raw = env('ENGINE_JSON');
  if (!raw) return {};
  const o = JSON.parse(raw) as Record<string, unknown>;
  if ('epochSeconds' in o) throw new Error('ENGINE_JSON may not set epochSeconds: it follows EPOCH_MS');
  const dropped = PROFILE_KEYS.filter((k) => k in o);
  if (dropped.length) {
    console.warn(`
!!! [engine] ENGINE_JSON tried to set ${dropped.join(', ')}. These belong to PROFILE and are IGNORED. Remove them from ENGINE_JSON. !!!
`);
    for (const k of dropped) delete o[k];
  }
  for (const [k, v] of Object.entries(o)) if (typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`ENGINE_JSON.${k} must be a number or boolean`);
  return o as Partial<GameConfig>;
};

// Small rooms would start in Darkness with the default threshold of 10.
const darknessFor = (minPlayers: number, base: GameConfig) => Number(env('DARKNESS_AT', String(Math.min(base.darknessAt, Math.max(2, Math.floor(minPlayers / 2))))));

// Engine defaults, then the profile (fuses in epochs), then EPOCH_MS, then
// ENGINE_JSON, then whatever the contract fixes (caps and price bps).
const baseConfig = (profile: ProfileName, contract: Partial<GameConfig>): GameConfig =>
  withConfig({ ...engineProfile(profile, EPOCH_SECONDS), epochSeconds: EPOCH_SECONDS, ...engineOverrides(), ...contract });

// One room's config: the base plus the room's own fee and size.
const roomConfig = (base: GameConfig, cr: ChainRound): GameConfig =>
  withConfig({ ...base, entryFee: strkNumber(cr.entryFee), minPlayers: cr.minPlayers, maxPlayers: cr.maxPlayers, darknessAt: darknessFor(cr.minPlayers, base) });

let chain: ChainAdapter;
let base: GameConfig;
let provider: RpcProvider | null = null;
let local: LocalChain | null = null;
let house: House | null = null;
let bots: BotManager | null = null;
let profile: ProfileName;
// The contract's owner and Fate (starknet mode): they create rooms without a
// seat and are exempt from the live room caps.
let houseCreators: { owner: string; fate: string } | null = null;
// The largest room minimum the house fills (0 without house players).
let houseMaxMin = 0;
// A wrong chain (EXPECT_CHAIN, also against LOCAL when MODE is missing), or
// mainnet without explicit EPOCH_MS and PROFILE, stops the boot here.
function guardBoot(chainId: string): void {
  const refused = bootError({ chainId, expectChain: env('EXPECT_CHAIN'), epochMs: env('EPOCH_MS'), profile: env('PROFILE') });
  if (refused) {
    console.error(`[boot] ${refused}`);
    process.exit(1);
  }
}
if (MODE === 'local') {
  guardBoot('LOCAL');
  profile = env('PROFILE', 'quick') as ProfileName;
  base = baseConfig(profile, {});
  const lr = localRules(base, {
    minEntryFee: parseStrk(env('LOCAL_MIN_FEE', '1')!),
    maxEntryFee: parseStrk(env('LOCAL_MAX_FEE', '100')!),
    minPlayersFloor: Number(env('LOCAL_PLAYERS_FLOOR', '4')),
    maxPlayersCap: Number(env('LOCAL_PLAYERS_CAP', '200')),
    maxLiveRounds: Number(env('LOCAL_MAX_LIVE', '8')),
    maxLobbyLead: Number(env('LOCAL_MAX_LEAD', String(6 * 3600))),
  });
  // Local auction windows: 2 / 6 / 9 epochs after the round opens.
  local = new LocalChain(lr, secrets.master, {
    challengeSeconds: 120,
    cancelGrace: 3600,
    stallTimeout: 3600,
    antidoteCommitStart: 2 * EPOCH_SECONDS,
    antidoteCommitEnd: 6 * EPOCH_SECONDS,
    antidoteRevealEnd: 9 * EPOCH_SECONDS,
  });
  chain = local;
  const lc = local;
  bots = new BotManager({ join: (id, a) => lc.join(id, a), buy: (id, a, k, q) => lc.buy(id, a, k, q) });
} else {
  const { StarknetChain } = await import('./starknet-chain.ts');
  provider = new RpcProvider({ nodeUrl: env('RPC_URL')! });
  // Before any contract call: a mainnet RPC_URL with a Sepolia GAME_ADDRESS (or
  // the reverse) must stop with this message, not a raw get_config error.
  guardBoot(shortString.decodeShortString(await provider.getChainId()));
  const sc = new StarknetChain({
    provider,
    gameAddress: env('GAME_ADDRESS')!,
    fateAddress: env('FATE_ADDRESS')!,
    fatePrivateKey: env('FATE_PRIVATE_KEY')!,
    startBlock: Number(env('START_BLOCK', '0')) || undefined,
    log: (m) => console.log(`[chain] ${m}`),
  });
  const cc = await sc.init();
  profile = env('PROFILE', sc.chainId === 'SN_MAIN' ? 'full' : 'quick') as ProfileName;
  // The engine must use the contract's caps and prices, never its own defaults.
  base = baseConfig(profile, {
    maxPassPurchases: cc.maxPassPurchases,
    maxLanterns: cc.maxLanterns,
    maxCharms: cc.maxCharms,
    maxMirrors: cc.maxMirrors,
    passBps: cc.passBps,
    passStepBps: cc.passStepBps,
    lanternBps: cc.lanternBps,
    charmBps: cc.charmBps,
    mirrorBps: cc.mirrorBps,
    // Shown as the base until a room is picked: the bounds, not a room.
    entryFee: strkNumber(cc.minEntryFee),
    minPlayers: cc.minPlayersFloor,
    maxPlayers: cc.maxPlayersCap,
  });
  if (cc.treasuryBps !== base.payoutBps.treasury) throw new Error(`contract treasury_bps ${cc.treasuryBps} does not match the engine (${base.payoutBps.treasury})`);
  chain = sc;
  houseCreators = { owner: normalizeAddress(cc.owner), fate: normalizeAddress(cc.fate) };
  // Optional house players for a public demo (see house.ts). Never on mainnet.
  const wantHouse = env('HOUSE_FILL', '1') !== '0';
  if (wantHouse && sc.chainId === 'SN_MAIN') {
    console.log('[chain] HOUSE_FILL is ignored on mainnet: house players are refused there');
  } else if (wantHouse) {
    const wallets = loadHouseWallets(path.resolve(root, env('HOUSE_KEYS', 'data/house-players.json')!));
    if (wallets.length) {
      const maxMin = Number(env('HOUSE_MAX_MIN', '4'));
      houseMaxMin = maxMin;
      house = new House({
        provider,
        chain: sc,
        chainId: sc.chainId,
        gameAddress: env('GAME_ADDRESS')!,
        tokenAddress: env('TOKEN_ADDRESS')!,
        maxMin,
        wallets,
        stateFile: path.resolve(root, 'data/house-state.json'),
        dailyRounds: Number(env('HOUSE_DAILY_ROUNDS', '3')),
        log: (m) => console.log(`[chain] ${m}`),
      });
      bots = new BotManager({});
      for (const a of house.addresses) bots.add(a);
      console.log(`[chain] ${wallets.length} house players for rooms of at most ${maxMin} minimum, up to ${env('HOUSE_DAILY_ROUNDS', '3')} filled rounds a day`);
    }
  }
  console.log(`[chain] ${sc.chainId}, game ${env('GAME_ADDRESS')}, rooms ${cc.minPlayersFloor} to ${cc.maxPlayersCap} players, fee ${formatStrk(cc.minEntryFee)} to ${formatStrk(cc.maxEntryFee)} STRK, up to ${cc.maxLiveRounds} live`);
}
console.log(`[engine] profile ${profile}, ${EPOCH_SECONDS}s epochs, fuses ${base.fuseMinStart}s to ${base.fuseMaxStart}s, ${base.freePasses} free passes`);

// Saved rounds belong to one deployment: a redeploy or another chain gets its own folder.
const scope = MODE === 'local' ? `LOCAL:${randomBytes(8).toString('hex')}` : `${chain.chainId}:${normalizeAddress(env('GAME_ADDRESS')!)}`;
const DATA_DIR = path.resolve(root, env('DATA_DIR', MODE === 'local' ? 'data/local' : `data/starknet/${chain.chainId}-${normalizeAddress(env('GAME_ADDRESS')!)}`)!);
const store = new Store(DATA_DIR);
if (MODE === 'local') store.clearRounds();

// Settings whose defaults depend on the chain (see boot.ts).
const defaults = chainDefaults(chain.chainId);
const AUTO = env('AUTO_ROUNDS', defaults.autoRounds) !== '0';
const START_WHEN_FULL = env('START_WHEN_FULL', defaults.startWhenFull) !== '0';

// Fate's gas reserve: a warning below FATE_WARN_STRK, and below FATE_MIN_STRK
// no automatic rooms and no treasury claims. Running rounds always continue.
const FATE_WARN = parseStrk(env('FATE_WARN_STRK', defaults.fateWarnStrk)!);
const FATE_MIN = parseStrk(env('FATE_MIN_STRK', defaults.fateMinStrk)!);
const FATE_CHECK_MS = 3 * 60_000;
const fate = { balance: null as bigint | null, warn: false, low: false, at: 0 };
async function checkFate(): Promise<void> {
  if (!chain.fateBalance) return;
  fate.at = Date.now();
  const bal = await chain.fateBalance();
  const wasLow = fate.low;
  fate.balance = bal;
  fate.warn = bal < FATE_WARN;
  fate.low = bal < FATE_MIN;
  if (fate.low) console.error(`[fate] balance ${formatStrk(bal)} STRK is below FATE_MIN_STRK ${formatStrk(FATE_MIN)}: no new rooms until it is topped up, running rounds continue`);
  else if (fate.warn) console.warn(`[fate] balance ${formatStrk(bal)} STRK is below FATE_WARN_STRK ${formatStrk(FATE_WARN)}: top it up`);
  else if (wasLow) console.log(`[fate] balance ${formatStrk(bal)} STRK: new rooms allowed again`);
}
await checkFate().catch((e) => console.warn('[fate] balance read failed:', (e as Error).message));


// TREASURY_AUTO (default 1): Fate claims each finished round's treasury share
// once its challenge window is over, and the Antidote forfeits (treasury.ts).
const treasury = chain.claimTreasury ? new TreasuryKeeper({ chain, auto: env('TREASURY_AUTO', '1') !== '0' }) : null;

const runners = new Map<string, RoundRunner>();
const botPlan = new Map<string, { target: number; actedEpoch: number; delayMs: number }>();
// When any round last closed an epoch (unix ms), for /api/health.
let lastEpochAt: number | null = null;

function addRunner(id: string): RoundRunner {
  const r = new RoundRunner({
    roundId: id,
    chain,
    makeCfg: (cr) => roomConfig(base, cr),
    epochMs: EPOCH_MS,
    masterSecret: secrets.master,
    secretScope: scope,
    fateReceiptKey: secrets.receipt,
    store,
    startWhenFull: START_WHEN_FULL,
  });
  r.on('error', (err) => console.error(`[round ${id}]`, (err as Error).message));
  r.on('epoch', (log) => {
    lastEpochAt = Date.now();
    console.log(`[round ${id}] epoch ${log.epoch}: ${log.survivors} alive, ${log.eliminated.length} out, ${log.cursesActive} curses${log.ended ? `, WINNER #${log.winner}` : ''}`);
  });
  runners.set(id, r);
  return r;
}

// Create-room bounds and the live count, as /api/info shows them (wei as strings).
const roomsInfo = (b: RoomBounds) => ({
  minEntryFee: b.minEntryFee.toString(),
  maxEntryFee: b.maxEntryFee.toString(),
  minPlayersFloor: b.minPlayersFloor,
  maxPlayersCap: b.maxPlayersCap,
  maxLiveRounds: b.maxLiveRounds,
  maxLobbyLead: b.maxLobbyLead,
  liveRounds: b.liveRounds,
});

// A Fate room's fee (STRK, default the minimum fee) and player range, all
// clamped to the current bounds.
function pickRoom(b: RoomBounds, feeStrk: string | undefined, minPlayers: string, maxPlayers: string) {
  const clampFee = (x: bigint) => (x < b.minEntryFee ? b.minEntryFee : x > b.maxEntryFee ? b.maxEntryFee : x);
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.floor(x)));
  const fee = clampFee(feeStrk ? parseStrk(feeStrk) : b.minEntryFee);
  const min = clamp(Number(minPlayers), b.minPlayersFloor, b.maxPlayersCap);
  const max = clamp(Number(maxPlayers), min, b.maxPlayersCap);
  return { fee, min, max };
}

// The automatic house room: AUTO_ENTRY_FEE (STRK, default the minimum fee),
// AUTO_MIN_PLAYERS (default the floor), AUTO_MAX_PLAYERS (default 40), all clamped to the bounds.
function autoRoom(b: RoomBounds) {
  const localMin = MODE === 'local' ? env('LOCAL_MIN_PLAYERS') : undefined;
  const localMax = MODE === 'local' ? env('LOCAL_MAX_PLAYERS') : undefined;
  return pickRoom(b, env('AUTO_ENTRY_FEE'), env('AUTO_MIN_PLAYERS', localMin ?? String(b.minPlayersFloor))!, env('AUTO_MAX_PLAYERS', localMax ?? '40')!);
}

// Rooms the owner or Fate created (LocalChain's Fate in local mode).
const isHouse = (a: string) =>
  houseCreators ? [houseCreators.owner, houseCreators.fate].includes(normalizeAddress(a)) : normalizeAddress(a) === normalizeAddress(LOCAL_FATE);

// Bots stop one seat short of the room's max, so the lobby timer decides the
// start and a human can still take a seat. They always reach the minimum.
const localBots = (min: number, max: number) => Math.max(min, Math.min(Number(env('LOCAL_BOTS', '59')), max - 1));

async function newLocalRound(): Promise<string> {
  const lobby = Number(env('LOBBY_SECONDS', '90'));
  const a = autoRoom(await chain.rooms());
  const id = await chain.createRound(Math.floor(Date.now() / 1000) + lobby, a.fee, a.min, a.max);
  addRunner(id);
  botPlan.set(id, { target: localBots(a.min, a.max), actedEpoch: -1, delayMs: 0 });
  console.log(`[local] round ${id} created, ${formatStrk(a.fee)} STRK, ${a.min} to ${a.max} players, lobby ${lobby}s`);
  return id;
}

async function createLocalRoom(o: { player: string; entryFee: string; minPlayers: number; maxPlayers: number; startInSeconds?: number }): Promise<string> {
  const lobby = o.startInSeconds ?? Number(env('LOBBY_SECONDS', '90'));
  const fee = parseStrk(o.entryFee);
  const id = local!.create(Math.floor(Date.now() / 1000) + lobby, fee, o.minPlayers, o.maxPlayers, o.player);
  addRunner(id);
  botPlan.set(id, { target: localBots(o.minPlayers, o.maxPlayers), actedEpoch: -1, delayMs: 0 });
  console.log(`[local] room ${id} created by ${o.player}, ${formatStrk(fee)} STRK, ${o.minPlayers} to ${o.maxPlayers} players, lobby ${lobby}s`);
  return id;
}

if (MODE === 'local') {
  if (AUTO) await newLocalRound();
} else {
  for (const id of await chain.listRoundIds()) addRunner(id);
  // A round this server already ran and that is still live keeps its runner
  // even if newer ids pushed it out of the last-100 window.
  for (const id of store.roundIds()) {
    if (runners.has(id)) continue;
    const saved = store.load(id) as { phase?: string } | null;
    if (saved && saved.phase !== 'ended' && saved.phase !== 'cancelled') addRunner(id);
  }
}

// Starknet: a room created from the web gets its runner on the first request
// for it, not at the next 30 s rescan. Only ids inside the rescan window
// (the last 100 rounds) or saved in this data dir qualify. The round count is read at most every few
// seconds, and each unknown id is looked up at most once per ID_RETRY_MS, so
// requests for made-up ids never hammer the RPC.
const COUNT_MAX_AGE_MS = 3_000;
const ID_RETRY_MS = 5_000;
const roundCount = { n: 0, at: 0, pending: null as Promise<number> | null };
const lastLookup = new Map<string, number>();
async function freshRoundCount(): Promise<number> {
  if (Date.now() - roundCount.at < COUNT_MAX_AGE_MS) return roundCount.n;
  roundCount.pending ??= chain
    .listRoundIds()
    .then((ids) => {
      roundCount.n = ids.length ? Math.max(...ids.map(Number)) : 0;
      roundCount.at = Date.now();
      return roundCount.n;
    })
    .finally(() => {
      roundCount.pending = null;
    });
  return roundCount.pending;
}
async function runnerOnDemand(id: string): Promise<RoundRunner | null> {
  const known = runners.get(id);
  if (known) return known;
  if (!/^[1-9]\d{0,15}$/.test(id)) return null;
  const n = Number(id);
  // Already inside the last count read: no RPC call needed.
  const inWindow = (count: number) => n <= count && (n > count - 100 || store.has(id));
  if (!inWindow(roundCount.n)) {
    const last = lastLookup.get(id) ?? 0;
    if (Date.now() - last < ID_RETRY_MS) return null;
    if (lastLookup.size > 1000) lastLookup.clear();
    lastLookup.set(id, Date.now());
    const count = await freshRoundCount().catch(() => 0);
    if (!inWindow(count)) return null;
  }
  return runners.get(id) ?? addRunner(id);
}

const webDist = path.join(root, 'apps/web/dist');
const initialRooms = await chain.rooms(0);
const ctx: AppContext = {
  chain,
  provider,
  runners,
  staticDir: fs.existsSync(webDist) ? webDist : null,
  findRunner: MODE === 'starknet' ? runnerOnDemand : undefined,
  info: {
    mode: MODE,
    chainId: chain.chainId,
    epochMs: EPOCH_MS,
    fateReceiptPublicKey: publicKeyOf(secrets.receipt),
    gameAddress: env('GAME_ADDRESS') ?? null,
    tokenAddress: env('TOKEN_ADDRESS') ?? null,
    testnet: chain.chainId !== MAINNET,
    explorer: env('EXPLORER_URL', defaults.explorer),
    // Browser-facing RPC. Never expose RPC_URL here: it may carry a private API key.
    rpcUrl: env('RPC_PUBLIC_URL') ?? null,
    timing: chain.timing,
    houseAddresses: house?.addresses ?? [],
    // The contract owner and Fate: rooms they create seat nobody, and the live
    // room caps do not bind them. null in local mode.
    owner: houseCreators?.owner ?? null,
    fate: houseCreators?.fate ?? null,
    // The base config: caps, epochs, free passes and price bps. Each room's
    // fee and size come with the room (GET /api/rounds, snapshot.chain).
    config: base,
    rooms: roomsInfo(initialRooms),
    // Players may open rooms only while max_live_rounds > 0; kept current.
    playerRooms: initialRooms.maxLiveRounds > 0,
    // false: a full room still waits for its start time.
    startWhenFull: START_WHEN_FULL,
    // Rounds whose treasury share this server will not claim soon (owner page).
    treasuryPending: [] as string[],
    forfeitsPending: false,
  },
  health: () => ({
    // The process answers; fateLow (no new rooms) and lastEpochAt (unix ms) carry the details.
    ok: true,
    chainId: chain.chainId,
    fateLow: fate.low,
    fateWarn: fate.warn,
    fateStrk: fate.balance === null ? null : formatStrk(fate.balance),
    lastEpochAt,
  }),
  dev: local
    ? {
        join: (roundId, player) => local!.join(roundId, player),
        buy: (roundId, player, kind, qty) => local!.buy(roundId, player, kind as 'pass', qty),
        antidote: (roundId, player, amount) => local!.bidAntidote(roundId, player, amount),
        newRound: async () => {
          const id = await newLocalRound();
          await refreshRooms();
          return id;
        },
        createRoom: async (o) => {
          const id = await createLocalRoom(o);
          await refreshRooms();
          return id;
        },
      }
    : null,
};

// set_room_bounds can change the bounds and challenge_seconds at any time, so
// everything /api/info shows from them is refreshed here. Rounds never read
// these: each keeps the config resolved from its own room (roomConfig).
async function refreshRooms(): Promise<void> {
  const b = await chain.rooms(0);
  ctx.info.rooms = roomsInfo(b);
  ctx.info.playerRooms = b.maxLiveRounds > 0;
  ctx.info.timing = chain.timing;
  if (treasury) {
    await treasury.refresh(fate.low);
    ctx.info.treasuryPending = treasury.pending(fate.low);
    ctx.info.forfeitsPending = treasury.forfeitsPending(fate.low);
  }
  // The shown base carries the current bounds, as built at boot (starknet only).
  if (MODE === 'starknet') ctx.info.config = withConfig({ ...base, entryFee: strkNumber(b.minEntryFee), minPlayers: b.minPlayersFloor, maxPlayers: b.maxPlayersCap });
}

createServer(ctx).listen(PORT, () => console.log(`The Curse (${MODE}) on http://localhost:${PORT}`));
console.log(`[rooms] auto rooms ${AUTO ? 'on' : 'off'}, ${START_WHEN_FULL ? 'a full room starts at once' : 'a full room waits for its start time'}`);
if (treasury) console.log(`[treasury] ${env('TREASURY_AUTO', '1') !== '0' ? 'Fate claims treasury shares and forfeits when due' : 'automatic claims off (TREASURY_AUTO=0): the owner page claims them'}`);

// Main loop.
let lastAutoRound = 0;
let creatingAuto = false;
let lastList = 0;
let lastRooms = 0;
let lastTreasury = 0;
setInterval(async () => {
  if (MODE === 'starknet' && Date.now() - lastList > 30_000) {
    lastList = Date.now();
    const ids = await chain.listRoundIds().catch(() => null);
    if (ids) for (const id of ids) if (!runners.has(id)) addRunner(id);
  }
  if (Date.now() - lastRooms > (MODE === 'local' ? 2_000 : 15_000)) {
    lastRooms = Date.now();
    void refreshRooms().catch(() => undefined);
  }
  if (chain.fateBalance && Date.now() - fate.at > FATE_CHECK_MS) void checkFate().catch((e) => console.warn('[fate] balance read failed:', (e as Error).message));
  if (treasury && Date.now() - lastTreasury > 60_000) {
    lastTreasury = Date.now();
    void treasury.tick([...runners.values()], fate.low).catch((e) => console.warn('[treasury] check failed:', (e as Error).message));
  }
  if (house) void house.tick(runners.values());
  for (const r of runners.values()) {
    void r.tick();
    if (house && !botPlan.has(r.roundId)) botPlan.set(r.roundId, { target: 0, actedEpoch: -1, delayMs: 0 });
    const plan = botPlan.get(r.roundId);
    if (!plan || !bots) continue;
    const info = r.chainInfo;
    // Up to 3 a second, never past the target (one short of max in local mode).
    // The seat count comes from LocalChain itself: chainInfo can lag a few ticks.
    if (info?.status === 'open' && local) {
      const seats = local.playerCount(r.roundId);
      if (seats < plan.target) bots.join(r.roundId, Math.min(3, plan.target - seats));
    }
    const s = r.state;
    if (r.phase === 'open' && s && plan.actedEpoch !== s.epoch) {
      // Act somewhere in the first half of the epoch, whatever its length.
      if (plan.delayMs === 0) plan.delayMs = Math.min(2000, Math.floor(EPOCH_MS * 0.15)) + Math.floor(Math.random() * EPOCH_MS * 0.35);
      if (Date.now() >= r.epochEndsAt - EPOCH_MS + plan.delayMs) {
        bots.act(r);
        plan.actedEpoch = s.epoch;
        plan.delayMs = 0;
      }
    }
  }
  // Keep one open house room while no room that could really start soon is
  // gathering. Owner and Fate are exempt from the live room caps on-chain, so a
  // crowd of player rooms never blocks it.
  if (MODE === 'starknet' && AUTO && !fate.low && !creatingAuto && Date.now() - lastAutoRound > 120_000) {
    const all = [...runners.values()];
    const lobby = Number(env('LOBBY_SECONDS', '3600'));
    const b = await chain.rooms(15_000).catch(() => null);
    // Ticks overlap while the read is in flight: check again after it.
    if (b && !creatingAuto && Date.now() - lastAutoRound > 120_000) {
      // A room counts only if it is no harder to fill and no dearer than the
      // auto room, and it starts within one auto lobby and is not long past
      // its start time while still short of players.
      const a0 = autoRoom(b);
      const fillable = Math.max(houseMaxMin, a0.min);
      const nowS = Math.floor(Date.now() / 1000);
      const soon = nowS + Math.min(lobby, b.maxLobbyLead);
      const gathering = all.some((r) => {
        if (r.phase !== 'lobby') return false;
        const c = r.chainInfo;
        // A runner not read from the chain yet counts as gathering, so a restart never doubles the room.
        if (!c) return true;
        if (c.status !== 'open') return false;
        // Never more than one gathering house room at a time.
        if (isHouse(c.creator)) return true;
        if (c.minPlayers > fillable || c.entryFee > a0.fee || c.startTime > soon) return false;
        return c.players.length >= c.minPlayers || c.startTime + 120 >= nowS;
      });
      if (!gathering) {
        lastAutoRound = Date.now();
        creatingAuto = true;
        (async () => {
          const a = autoRoom(b);
          const lead = Math.min(lobby, b.maxLobbyLead);
          const id = await chain.createRound((await chain.now()) + lead, a.fee, a.min, a.max);
          if (!runners.has(id)) addRunner(id);
          await refreshRooms();
          console.log(`[chain] round ${id} created, ${formatStrk(a.fee)} STRK, ${a.min} to ${a.max} players, lobby ${lead}s`);
        })()
          .catch((e) => console.error('[chain] create_round failed:', (e as Error).message))
          .finally(() => {
            creatingAuto = false;
          });
      }
    }
  }
  // Local: bots fill every room up to its lobby timer, so the automatic room only
  // comes back when nothing is gathering or playing (one house room at a time).
  // Fate is exempt from the live room cap, as on-chain.
  if (MODE === 'local' && AUTO) {
    const all = [...runners.values()];
    const anyLobby = all.some((r) => r.phase === 'lobby');
    const playing = all.filter((r) => ['starting', 'open', 'resolving', 'finishing'].includes(r.phase)).length;
    if (!anyLobby && playing === 0) await newLocalRound().catch((e) => console.error('[local] create failed:', (e as Error).message));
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
