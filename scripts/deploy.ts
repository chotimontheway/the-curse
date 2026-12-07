// Deploys the deployer account (if needed), declares CurseGame and deploys it
// on Sepolia. Writes GAME_ADDRESS, FATE_ADDRESS, TOKEN_ADDRESS and START_BLOCK
// into .env. Build the contract first: `cd contracts && scarb build`.
//
// Profile: PROFILE=quick (default on Sepolia) uses small prices, few players
// and short windows so a whole round can be tested in an afternoon.
// PROFILE=full uses the production numbers from the design.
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
const get = (k: string, d?: string) => process.env[k] ?? env[k] ?? d;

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
const cfg = quick
  ? { entry: 1, pass: 0.2, lantern: 0.5, charm: 0.3, mirror: 0.4, smoke: 0.2, min: Number(get('MIN_PLAYERS', '4')), max: Number(get('MAX_PLAYERS', '40')), challenge: 600, cancelGrace: 6 * H, stall: 2 * H, bidFrom: 10 * 60, bidTo: 20 * 60, revealTo: 25 * 60 }
  : { entry: 10, pass: 2, lantern: 5, charm: 3, mirror: 4, smoke: 2, min: 50, max: 200, challenge: 24 * H, cancelGrace: 24 * H, stall: 6 * H, bidFrom: 12 * H, bidTo: 17 * H, revealTo: 19 * H };
const u = (x: number) => {
  const v = uint256.bnToUint256(strk(x));
  return [v.low, v.high];
};
const calldata = [
  address, // owner
  fate,
  STRK,
  get('TREASURY_ADDRESS', address)!,
  ...u(cfg.entry),
  ...u(cfg.pass),
  ...u(cfg.lantern),
  ...u(cfg.charm),
  ...u(cfg.mirror),
  ...u(cfg.smoke),
  5, // max_pass_purchases
  3, // max_lanterns
  cfg.min,
  cfg.max,
  1000, // treasury_bps, must equal the engine's treasury share
  cfg.challenge,
  cfg.cancelGrace,
  cfg.stall,
  cfg.bidFrom, // antidote_commit_start (seconds after the round opens)
  cfg.bidTo, // antidote_commit_end
  cfg.revealTo, // antidote_reveal_end
  Number(get('RANDOMNESS_DELAY', '11')),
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
  ...(fate === address ? { FATE_PRIVATE_KEY: priv } : {}),
  // Fate's own secrets: the round secret root and the key that signs receipts.
  ...(get('MASTER_SECRET') ? {} : { MASTER_SECRET: '0x' + randomBytes(31).toString('hex') }),
  ...(get('FATE_RECEIPT_KEY') ? {} : { FATE_RECEIPT_KEY: stark.randomAddress() }),
});
console.log('.env updated. Start the server with: npm run server');
