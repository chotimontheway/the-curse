// Deploys the deployer account (if needed), declares CurseGame and deploys it
// on Sepolia. Writes GAME_ADDRESS, FATE_ADDRESS, TOKEN_ADDRESS and START_BLOCK
// into .env. Build the contract first: `cd contracts && scarb build`.
//
// Anyone may create a room within the bounds set here (entry fee, min and max
// players, live rooms, lobby lead). Shop prices are basis points of each
// room's own entry fee, so they scale with the room.
//
// Profile: PROFILE=quick (default on Sepolia) uses small fees, small rooms
// and short Antidote windows (60 s / 180 s / 270 s after open) so a 4-player
// demo round takes about 6 minutes. PROFILE=full uses the production numbers.
// The server reads the same PROFILE for its engine fuses.
//
// On mainnet run the server with HOUSE_FILL=0: the server refuses house players there anyway.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Account, RpcProvider, CallData, ec, hash, json, num, uint256, shortString, stark } from 'starknet';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
const env: Record<string, string> = {};
for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const get = (k: string, d?: string) => process.env[k] || env[k] || d; // an empty value counts as unset

const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const WEI = 10n ** 18n;
const strk = (x: number) => (BigInt(Math.round(x * 1000)) * WEI) / 1000n;

const provider = new RpcProvider({ nodeUrl: get('RPC_URL')! });
const address = get('DEPLOYER_ADDRESS')!;
const priv = get('DEPLOYER_PRIVATE_KEY')!;
const classHash = get('DEPLOYER_CLASS_HASH')!;
const account = new Account({ provider, address, signer: priv });

async function balance(addr: string): Promise<bigint> {
  const out = await provider.callContract({ contractAddress: STRK, entrypoint: 'balanceOf', calldata: [addr] });
  return BigInt(out[0]) + (BigInt(out[1]) << 128n);
}

function saveEnv(values: Record<string, string>) {
  let text = fs.readFileSync(envFile, 'utf8');
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, `${k}=${v}`) : `${text.trimEnd()}\n${k}=${v}\n`;
  }
  fs.writeFileSync(envFile, text, { mode: 0o600 });
}

const chain = shortString.decodeShortString(await provider.getChainId());
if (chain !== 'SN_SEPOLIA' && get('ALLOW_MAINNET') !== 'yes') throw new Error(`refusing to deploy on ${chain}`);
console.log(`network ${chain}, deployer ${address}`);

// 1. The deployer account itself.
const deployed = await provider.getClassHashAt(address).then(() => true, () => false);
const bal = await balance(address);
console.log(`STRK balance ${Number(bal / 10n ** 15n) / 1000}`);
if (!deployed) {
  if (bal === 0n) throw new Error('fund the deployer address with Sepolia STRK first');
  const pub = ec.starkCurve.getStarkKey(priv);
  const { transaction_hash, contract_address } = await account.deployAccount({ classHash, constructorCalldata: CallData.compile({ publicKey: pub }), addressSalt: pub });
  await provider.waitForTransaction(transaction_hash);
  console.log(`account deployed ${contract_address} (${transaction_hash})`);
}

// 2. Declare and deploy the game.
const art = (f: string) => json.parse(fs.readFileSync(path.join(root, 'contracts/target/dev', f), 'utf8'));
const contract = art('the_curse_CurseGame.contract_class.json');
const casm = art('the_curse_CurseGame.compiled_contract_class.json');
// starknet.js puts a 50% margin on both gas amount and price; for a large
// class that cap can exceed the balance. Keep a smaller margin instead.
const classHash0 = hash.computeContractClassHash(contract);
const declared = await provider.getClassByHash(classHash0).then(() => true, () => false);
let decl = { class_hash: classHash0, transaction_hash: '' };
if (!declared) {
  const est = await account.estimateDeclareFee({ contract, casm });
  const rb = est.resourceBounds;
  const trim = (x: bigint | number | string) => (BigInt(x) * 3n) / 4n;
  const resourceBounds = { ...rb, l2_gas: { max_amount: trim(rb.l2_gas.max_amount), max_price_per_unit: trim(rb.l2_gas.max_price_per_unit) } };
  const cap = BigInt(resourceBounds.l2_gas.max_amount) * BigInt(resourceBounds.l2_gas.max_price_per_unit);
  console.log(`declare fee cap ${Number(cap / 10n ** 15n) / 1000} STRK`);
  decl = await account.declare({ contract, casm }, { resourceBounds } as never);
  await provider.waitForTransaction(decl.transaction_hash);
}
console.log(`class ${decl.class_hash}`);

const quick = get('PROFILE', chain === 'SN_SEPOLIA' ? 'quick' : 'full') === 'quick';
const fate = get('FATE_ADDRESS', address)!;
const H = 3600;
// Prices in basis points of the room's entry fee: passes 0.2, 0.3, 0.4, 0.5,
// 0.6 x fee; Lantern flat 0.3 x fee; Charm 0.3 and Mirror 0.4 x fee, the
// second of each kind costs double. Caps per player: 5 passes, 3 Lanterns, 2 Charms, 2 Mirrors.
const shop = { passBps: 2000, passStepBps: 1000, lanternBps: 3000, charmBps: 3000, mirrorBps: 4000, maxPasses: 5, maxLanterns: 3, maxCharms: 2, maxMirrors: 2 };
const cfg = quick
  ? { minFee: 1, maxFee: 100, floor: Number(get('MIN_PLAYERS', '4')), cap: Number(get('MAX_PLAYERS', '40')), live: 8, lead: 6 * H, challenge: 600, cancelGrace: 6 * H, stall: 2 * H, bidFrom: 60, bidTo: 180, revealTo: 270 }
  : { minFee: 10, maxFee: 1000, floor: 50, cap: 200, live: 20, lead: 48 * H, challenge: 24 * H, cancelGrace: 24 * H, stall: 6 * H, bidFrom: 12 * H, bidTo: 17 * H, revealTo: 19 * H };
const u = (x: number) => {
  const v = uint256.bnToUint256(strk(x));
  return [v.low, v.high];
};
// The constructor takes Config as one struct; these felts follow its field order exactly.
const calldata = [
  address, // owner
  fate,
  STRK, // token
  get('TREASURY_ADDRESS', address)!, // treasury: only the first one, the owner can change it with set_treasury
  ...u(cfg.minFee), // min_entry_fee (u256)
  ...u(cfg.maxFee), // max_entry_fee (u256)
  cfg.floor, // min_players_floor
  cfg.cap, // max_players_cap
  cfg.live, // max_live_rounds
  cfg.lead, // max_lobby_lead (seconds)
  shop.passBps, // pass_bps
  shop.passStepBps, // pass_step_bps
  shop.lanternBps, // lantern_bps
  shop.charmBps, // charm_bps
  shop.mirrorBps, // mirror_bps
  shop.maxPasses, // max_pass_purchases
  shop.maxLanterns, // max_lanterns
  shop.maxCharms, // max_charms
  shop.maxMirrors, // max_mirrors
  1000, // treasury_bps, must equal the engine's treasury share
  cfg.challenge, // challenge_seconds
  cfg.cancelGrace, // cancel_grace
  cfg.stall, // stall_timeout
  cfg.bidFrom, // antidote_commit_start (seconds after the round opens)
  cfg.bidTo, // antidote_commit_end
  cfg.revealTo, // antidote_reveal_end
  Number(get('RANDOMNESS_DELAY', '11')), // randomness_delay, at least 11
].map((x) => num.toHex(x));

const dep = await account.deployContract({ classHash: decl.class_hash, constructorCalldata: calldata });
await provider.waitForTransaction(dep.transaction_hash);
const block = await provider.getBlockNumber();
console.log(`CurseGame deployed at ${dep.contract_address} (${dep.transaction_hash})`);

saveEnv({
  MODE: 'starknet',
  GAME_ADDRESS: dep.contract_address,
  FATE_ADDRESS: fate,
  TOKEN_ADDRESS: STRK,
  START_BLOCK: String(block - 5),
  // The server's engine fuses follow the same profile.
  PROFILE: quick ? 'quick' : 'full',
  ...(fate === address ? { FATE_PRIVATE_KEY: priv } : {}),
  // Fate's own secrets: the round secret root and the key that signs receipts.
  ...(get('MASTER_SECRET') ? {} : { MASTER_SECRET: '0x' + randomBytes(31).toString('hex') }),
  ...(get('FATE_RECEIPT_KEY') ? {} : { FATE_RECEIPT_KEY: stark.randomAddress() }),
});
console.log(`profile ${quick ? 'quick' : 'full'}: fee ${cfg.minFee} to ${cfg.maxFee} STRK, ${cfg.floor} to ${cfg.cap} players, ${cfg.live} live rooms`);
if (chain === 'SN_MAIN') console.log('mainnet: set HOUSE_FILL=0 for the server (house players are refused on mainnet).');
console.log('.env updated. Check the config with: node scripts/chain-status.ts, then start the server with: npm run server');
