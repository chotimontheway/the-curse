// Independent check of a finished round: downloads the reveal bundle from the
// server, reads every event of the round from the CurseGame contract, and
// replays the round with the engine against the on-chain record.
//   node scripts/verify-round.ts <round> [server url]
// Needs RPC_URL and GAME_ADDRESS (from the env file or the environment; ENV_FILE picks the
// file, relative to the repo root, default .env).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcProvider, hash, num } from 'starknet';
import { verifyBundle, bundleHash } from '@curse/engine';
import type { ChainRecord, ChainPurchase, RevealBundle, CreditKind } from '@curse/engine';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env: Record<string, string> = {};
const envFile = path.resolve(root, process.env.ENV_FILE || '.env');
if (fs.existsSync(envFile)) {
  for (const l of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
const get = (k: string, d?: string) => process.env[k] ?? env[k] ?? d;
const round = process.argv[2];
if (!round) throw new Error('usage: node scripts/verify-round.ts <round> [server url]');
const server = process.argv[3] ?? get('SERVER_URL', `http://localhost:${get('PORT', '8820')}`)!;
const game = get('GAME_ADDRESS')!;
const provider = new RpcProvider({ nodeUrl: get('RPC_URL')! });

const sel = (n: string) => BigInt(hash.getSelectorFromName(n));
const S = {
  starting: sel('RoundStarting'),
  opened: sel('RoundOpened'),
  committed: sel('EpochCommitted'),
  finalized: sel('EpochFinalized'),
  purchased: sel('Purchased'),
  won: sel('AntidoteWon'),
  result: sel('ResultSubmitted'),
};
// Purchased.kind, the same map as packages/server/src/starknet-chain.ts. Id 3 (the old Smoke) no longer exists.
const KIND: Record<number, CreditKind> = { 0: 'pass', 1: 'charm', 2: 'mirror', 4: 'lantern' };

const bundle = (await (await fetch(`${server}/api/rounds/${round}/bundle`)).json()) as RevealBundle & { error?: string };
if (bundle.error) throw new Error(bundle.error);

// Every event of this round, in order.
const events: { key: bigint; d: bigint[] }[] = [];
let token: string | undefined;
const from = Number(get('START_BLOCK', '0'));
do {
  const chunk = await provider.getEvents({
    address: game,
    from_block: { block_number: from },
    to_block: 'latest',
    keys: [[], [num.toHex(round)]],
    chunk_size: 1000,
    ...(token ? { continuation_token: token } : {}),
  });
  for (const e of chunk.events) events.push({ key: BigInt(e.keys[0]), d: e.data.map((x) => BigInt(x)) });
  token = chunk.continuation_token;
} while (token);

const hex = (x: bigint) => num.toHex(x);
const span = (d: bigint[], at: number): [number[], number] => {
  const n = Number(d[at]);
  return [d.slice(at + 1, at + 1 + n).map(Number), at + 1 + n];
};
const rec: ChainRecord = { epochs: new Map(), purchases: [] };
let postedBundleHash: string | undefined;
const unknownKinds: number[] = [];
for (const { key, d } of events) {
  if (key === S.starting) {
    rec.playersHash = hex(d[1]);
    rec.secretCommit = hex(d[2]);
  } else if (key === S.opened) {
    rec.seed = hex(d[0]);
    rec.openStateHash = hex(d[1]);
    rec.openRiskList = span(d, 2)[0];
  } else if (key === S.committed) {
    const e = Number(d[0]);
    rec.epochs.set(e, { ...(rec.epochs.get(e) ?? {}), actionsHash: hex(d[1]) });
  } else if (key === S.finalized) {
    const e = Number(d[0]);
    const [riskList, next] = span(d, 3);
    const [eliminated] = span(d, next);
    rec.epochs.set(e, { ...(rec.epochs.get(e) ?? {}), randomness: hex(d[1]), stateHash: hex(d[2]), riskList, eliminated });
  } else if (key === S.purchased) {
    // player, index, kind, qty, cost.low, cost.high, epoch, seq
    const kind = KIND[Number(d[2])];
    if (!kind) unknownKinds.push(Number(d[2]));
    const p: ChainPurchase = { ref: `${round}:${Number(d[7])}`, epoch: Number(d[6]), index: Number(d[1]), kind: kind ?? ('unknown' as CreditKind), qty: Number(d[3]) };
    rec.purchases!.push(p);
  } else if (key === S.won) {
    // player, index, bid.low, bid.high, epoch, seq
    rec.purchases!.push({ ref: `${round}:${Number(d[5])}`, epoch: Number(d[4]), index: Number(d[1]), kind: 'antidote', qty: 1 });
  } else if (key === S.result) {
    postedBundleHash = hex(d[0]);
  }
}
rec.purchases!.sort((a, b) => Number(a.ref.split(':')[1]) - Number(b.ref.split(':')[1]));

// Pool and per-player payouts straight from storage.
const call = async (entrypoint: string, calldata: (string | number)[]) => (await provider.callContract({ contractAddress: game, entrypoint, calldata: calldata.map((x) => num.toHex(x)) })).map((x) => BigInt(x));
// Round felts: status, start_time, player_count, pool(2), ... antidote_void at
// [25], then the room fields appended after it: entry_fee(2) at [26..27],
// min_players [28], max_players [29], creator [30].
const r = await call('get_round', [round]);
if (r.length < 31) throw new Error(`get_round returned ${r.length} felts, expected 31: is GAME_ADDRESS a v2 contract?`);
rec.pool = (r[3] + (r[4] << 128n)).toString();
const entryFeeWei = r[26] + (r[27] << 128n);
rec.minPlayers = Number(r[28]);
rec.maxPlayers = Number(r[29]);
const creator = hex(r[30]);
const payouts: string[] = [];
for (let i = 0; i < bundle.players.length; i++) {
  const who = (await call('player_at', [round, i]))[0];
  const st = await call('player_stats', [round, hex(who)]);
  // index_plus_one, eliminated, passes_bought, lanterns_bought, paid(2), payout(2), ...
  payouts.push((st[6] + (st[7] << 128n)).toString());
}
rec.payouts = payouts;

const report = verifyBundle(bundle, rec);
for (const k of unknownKinds) report.errors.push(`a Purchased event carries unknown kind ${k}`);
// The engine's ChainRecord has no fee field, so the room fee is checked here:
// the bundle's entryFee (STRK) must be the on-chain fee exactly.
const WEI = 10n ** 18n;
const feeStrk = `${entryFeeWei / WEI}${entryFeeWei % WEI ? '.' + (entryFeeWei % WEI).toString().padStart(18, '0').replace(/0+$/, '') : ''}`;
if (Number(feeStrk) !== bundle.config.entryFee) report.errors.push(`the bundle's entry fee ${bundle.config.entryFee} STRK differs from the on-chain room fee ${feeStrk} STRK`);
if (report.errors.length) report.ok = false;
const bh = bundleHash(bundle);
if (!postedBundleHash || BigInt(postedBundleHash) !== BigInt(bh)) report.errors.push('the bundle hash differs from the one posted on-chain');
console.log(`room: ${feeStrk} STRK entry, ${rec.minPlayers} to ${rec.maxPlayers} players, created by ${creator}`);
console.log(`round ${round}: ${events.length} events, ${rec.epochs.size} epochs on-chain, ${rec.purchases!.length} purchases, pool ${Number(BigInt(rec.pool) / 10n ** 15n) / 1000} STRK`);
console.log(`bundle hash ${bh} ${postedBundleHash && BigInt(postedBundleHash) === BigInt(bh) ? 'matches' : 'DOES NOT match'} the chain`);
if (report.errors.length === 0) console.log(`OK: all ${report.epochsChecked} epochs, the secret commitment, every purchase and every payout check out.`);
else {
  console.log(`FAILED (${report.errors.length} problems):`);
  for (const e of report.errors) console.log(`  - ${e}`);
  process.exitCode = 1;
}
