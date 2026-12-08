// The owner changes the bounds every NEW room must fit: entry fee range,
// player floor and cap, live player rooms, lobby lead and the challenge window.
// A room keeps the fee and player range it was created with. challenge_seconds
// sets the window of every result submitted after the change. max_live_rounds 0
// means only the owner and Fate open rooms.
//   node scripts/set-room-bounds.ts [--min-entry-fee 50] [--max-entry-fee 100] [--min-players-floor 4]
//     [--max-players-cap 12] [--max-live-rounds 0] [--max-lobby-lead 604800] [--challenge-seconds 43200] [--yes]
// Values left out stay as they are on-chain. Fees are in STRK, times in seconds.
// Each flag may also come from the environment (BOUNDS_MIN_ENTRY_FEE and so on).
// Prints the current and new bounds; sends only with --yes, signed by
// DEPLOYER_ADDRESS / DEPLOYER_PRIVATE_KEY, which must be the contract owner.
// ENV_FILE picks the env file (relative to the repo root, default .env).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Account, RpcProvider, num, uint256, shortString } from 'starknet';

const FIELDS = [
  { flag: 'min-entry-fee', key: 'minFee', strk: true },
  { flag: 'max-entry-fee', key: 'maxFee', strk: true },
  { flag: 'min-players-floor', key: 'floor' },
  { flag: 'max-players-cap', key: 'cap' },
  { flag: 'max-live-rounds', key: 'live' },
  { flag: 'max-lobby-lead', key: 'lead' },
  { flag: 'challenge-seconds', key: 'challenge' },
] as const;
type Key = (typeof FIELDS)[number]['key'];
const envKey = (flag: string) => `BOUNDS_${flag.replace(/-/g, '_').toUpperCase()}`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`usage: [ENV_FILE=.env] node scripts/set-room-bounds.ts [options] [--yes]
${FIELDS.map((f) => `  --${f.flag.padEnd(18)} ${('strk' in f ? 'STRK' : f.key === 'lead' || f.key === 'challenge' ? 'seconds' : 'count').padEnd(8)} or ${envKey(f.flag)}`).join('\n')}
  --yes                send the transaction (without it the script only prints)
Values left out stay as they are. Signed by DEPLOYER_ADDRESS, which must be the contract owner.
Mainnet launch values: --min-entry-fee 50 --max-entry-fee 100 --min-players-floor 4 --max-players-cap 12
  --max-live-rounds 0 --max-lobby-lead 604800 --challenge-seconds 43200`);
  process.exit(0);
}
const opts: Record<string, string> = {};
let yes = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--yes') {
    yes = true;
    continue;
  }
  const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
  if (!m || !FIELDS.some((f) => f.flag === m[1])) throw new Error(`unknown option ${a} (see --help)`);
  const v = m[2] ?? args[++i];
  if (v === undefined) throw new Error(`${a} needs a value`);
  opts[m[1]] = v;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.resolve(root, process.env.ENV_FILE || '.env');
const env: Record<string, string> = {};
for (const l of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const get = (k: string, d?: string) => process.env[k] || env[k] || d; // an empty value counts as unset

const WEI = 10n ** 18n;
// "1.5" -> wei, exactly.
const parseStrk = (x: string) => {
  const m = x.trim().match(/^(\d+)(?:\.(\d{1,18}))?$/);
  if (!m) throw new Error(`bad STRK amount ${x}`);
  return BigInt(m[1]) * WEI + BigInt((m[2] ?? '').padEnd(18, '0') || '0');
};
const fmtStrk = (w: bigint) => `${w / WEI}${w % WEI ? '.' + (w % WEI).toString().padStart(18, '0').replace(/0+$/, '') : ''}`;
const parseWhole = (x: string, what: string) => {
  if (!/^\d+$/.test(x.trim())) throw new Error(`${what} must be a whole number, not ${x}`);
  return BigInt(x.trim());
};

const game = get('GAME_ADDRESS');
const owner = get('DEPLOYER_ADDRESS');
if (!game) throw new Error('GAME_ADDRESS is not set');
if (!owner) throw new Error('DEPLOYER_ADDRESS (the owner) is not set');
const provider = new RpcProvider({ nodeUrl: get('RPC_URL')! });
const chain = shortString.decodeShortString(await provider.getChainId());
if (get('EXPECT_CHAIN') && get('EXPECT_CHAIN') !== chain) throw new Error(`RPC_URL is on ${chain}, but EXPECT_CHAIN is ${get('EXPECT_CHAIN')}`);

// get_config, flat: owner, fate, token, treasury, min_entry_fee(2), max_entry_fee(2),
// min_players_floor, max_players_cap, max_live_rounds, max_lobby_lead, 10 shop and
// treasury fields, challenge_seconds [22], ...
const readBounds = async () => {
  const r = (await provider.callContract({ contractAddress: game, entrypoint: 'get_config', calldata: [] })).map((x) => BigInt(x));
  if (r.length < 29) throw new Error(`get_config returned ${r.length} felts, expected 29`);
  const b: Record<Key, bigint> = { minFee: r[4] + (r[5] << 128n), maxFee: r[6] + (r[7] << 128n), floor: r[8], cap: r[9], live: r[10], lead: r[11], challenge: r[22] };
  return { owner: num.toHex(r[0]), b };
};
const cur = await readBounds();
const next = { ...cur.b };
for (const f of FIELDS) {
  const raw = opts[f.flag] ?? process.env[envKey(f.flag)];
  if (raw === undefined || raw === '') continue;
  next[f.key] = 'strk' in f ? parseStrk(raw) : parseWhole(raw, `--${f.flag}`);
}

const show = (b: Record<Key, bigint>) =>
  `entry fee ${fmtStrk(b.minFee)} to ${fmtStrk(b.maxFee)} STRK, players ${b.floor} to ${b.cap}, max live rounds ${b.live}${b.live === 0n ? ' (only the owner and Fate open rooms)' : ''}, max lobby lead ${b.lead} s, challenge ${b.challenge} s`;
console.log(`network ${chain}, game ${game}`);
console.log(`current: ${show(cur.b)}`);
console.log(`new:     ${show(next)}`);

// The same checks as the contract, so a bad value fails here and not on-chain.
const U32 = 2n ** 32n - 1n;
const U64 = 2n ** 64n - 1n;
const problems: string[] = [];
if (next.minFee <= 0n) problems.push('min entry fee must be above 0');
if (next.maxFee < next.minFee) problems.push('max entry fee is below the min entry fee');
if (next.floor < 2n) problems.push('min players floor must be at least 2');
if (next.cap < next.floor) problems.push('max players cap is below the floor');
if (next.lead <= 0n) problems.push('max lobby lead must be above 0');
if (next.challenge <= 0n) problems.push('challenge seconds must be above 0');
if (next.floor > U32 || next.cap > U32 || next.live > U32) problems.push('players floor, cap and live rounds must fit in u32');
if (next.lead > U64 || next.challenge > U64) problems.push('lobby lead and challenge seconds must fit in u64');
if (BigInt(owner) !== BigInt(cur.owner)) problems.push(`DEPLOYER_ADDRESS ${owner} is not the contract owner (${cur.owner})`);
// process.exit right after RPC calls can crash Node on Windows, so the script ends by control flow.
let send = false;
if (problems.length) {
  for (const p of problems) console.log(`refused: ${p}`);
  process.exitCode = 1;
} else if (FIELDS.every((f) => next[f.key] === cur.b[f.key])) {
  console.log('nothing to change');
} else {
  if (next.challenge !== cur.b.challenge) console.log('note: the new challenge window also applies to results of running rounds submitted after this change.');
  if (yes) send = true;
  else console.log('Nothing sent. Run again with --yes to send set_room_bounds.');
}

if (send) {
  const u = (x: bigint) => {
    const v = uint256.bnToUint256(x);
    return [v.low, v.high];
  };
  const account = new Account({ provider, address: owner, signer: get('DEPLOYER_PRIVATE_KEY')! });
  const calldata = [...u(next.minFee), ...u(next.maxFee), next.floor, next.cap, next.live, next.lead, next.challenge].map((x) => num.toHex(x));
  const { transaction_hash } = await account.execute({ contractAddress: game, entrypoint: 'set_room_bounds', calldata });
  const rc = (await provider.waitForTransaction(transaction_hash)) as unknown as { execution_status?: string; revert_reason?: string };
  if (rc.execution_status && rc.execution_status !== 'SUCCEEDED') throw new Error(`set_room_bounds reverted: ${rc.revert_reason ?? 'unknown'} (${transaction_hash})`);
  console.log(`set_room_bounds ok (${transaction_hash})`);
  console.log(`on-chain: ${show((await readBounds()).b)}`);
}
