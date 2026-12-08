// Deploys the deployer account (if needed), declares CurseGame and deploys it.
// Writes GAME_ADDRESS, FATE_ADDRESS, TOKEN_ADDRESS, START_BLOCK and the server
// settings into the env file. Build the contract first: `cd contracts && scarb build`.
//
// ENV_FILE picks the env file (relative to the repo root, default .env), so a
// mainnet file such as mainnet.env never touches the Sepolia .env. The file must
// be git-ignored (*.env is): the script refuses one that git would commit.
//
// Anyone may create a room within the bounds set here (entry fee, min and max
// players, live rooms, lobby lead). Shop prices are basis points of each
// room's own entry fee, so they scale with the room. The owner can change the
// room bounds later with scripts/set-room-bounds.ts.
//
// CONTRACT_PROFILE picks the contract values:
//   quick   (default on Sepolia) small fees, small rooms and short Antidote windows
//           (60 s / 180 s / 270 s after open) so a 4-player demo round takes about 6 minutes
//   full    the old production numbers
//   mainnet (default on SN_MAIN) the launch values: 50 to 100 STRK, 4 to 12 players,
//           no player rooms (max_live_rounds 0, only the owner and Fate open rooms),
//           rooms opened up to 7 days ahead
// On Sepolia an old PROFILE=full still picks full when CONTRACT_PROFILE is unset.
// The engine PROFILE written to the env file is ENGINE_PROFILE (default quick; on
// Sepolia an existing PROFILE is kept). The server reads it for its engine fuses.
//
// Mainnet (SN_MAIN, or CONTRACT_PROFILE=mainnet anywhere) needs ALLOW_MAINNET=yes,
// an explicit FATE_ADDRESS (not the deployer: create it on the VPS with
// `ROLE=fate node scripts/new-account.ts`) and an explicit TREASURY_ADDRESS (the
// deployer only with ALLOW_OWNER_TREASURY=yes). It prints the config and stops;
// run it again with CONFIRM=yes to send. Fate's secrets are never written here.
// RPC_URL must be set, and when EXPECT_CHAIN is set the RPC must be on that chain;
// ALLOW_MAINNET=yes with a Sepolia RPC (and no CONTRACT_PROFILE=mainnet) is refused.
//   node scripts/deploy.ts --help
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Account, RpcProvider, CallData, ec, hash, json, num, uint256, shortString, stark } from 'starknet';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`usage: [ENV_FILE=.env] [CONTRACT_PROFILE=quick|full|mainnet] [ENGINE_PROFILE=quick|full] node scripts/deploy.ts
  Reads RPC_URL (required), DEPLOYER_ADDRESS, DEPLOYER_PRIVATE_KEY, DEPLOYER_CLASS_HASH from the env file.
  EXPECT_CHAIN, when set, must match the chain of RPC_URL. The env file must be git-ignored.
  Sepolia: FATE_ADDRESS and TREASURY_ADDRESS default to the deployer, MIN_PLAYERS and MAX_PLAYERS
  set the quick room size, RANDOMNESS_DELAY (default 11).
  Mainnet (SN_MAIN or CONTRACT_PROFILE=mainnet): ALLOW_MAINNET=yes, FATE_ADDRESS (not the deployer),
  TREASURY_ADDRESS (the deployer only with ALLOW_OWNER_TREASURY=yes), EXPECT_CHAIN=SN_MAIN in the
  env file, then CONFIRM=yes to send.
  Example: ENV_FILE=mainnet.env CONFIRM=yes node scripts/deploy.ts`);
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.resolve(root, process.env.ENV_FILE || '.env');
const envName = path.relative(root, envFile) || envFile;
const env: Record<string, string> = {};
for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const get = (k: string, d?: string) => process.env[k] || env[k] || d; // an empty value counts as unset

// The repo is public: refuse an env file that git would commit (skipped when
// git is missing or the file is outside the repo).
const ignored = spawnSync('git', ['check-ignore', '-q', envFile], { cwd: root });
if (!ignored.error && ignored.status === 1) throw new Error(`${envName} is not git-ignored and would be committed with its keys; name it like mainnet.env (*.env is ignored)`);
if (!get('RPC_URL')) throw new Error(`set RPC_URL in ${envName}`);

const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const WEI = 10n ** 18n;
const strk = (x: number) => (BigInt(Math.round(x * 1000)) * WEI) / 1000n;
const same = (a: string, b: string) => BigInt(a) === BigInt(b);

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
const expectChain = get('EXPECT_CHAIN');
if (expectChain && expectChain !== chain) throw new Error(`RPC_URL is on ${chain}, but EXPECT_CHAIN is ${expectChain}`);

// 0. The config, settled and printed before any transaction.
const contractProfile = get('CONTRACT_PROFILE', chain === 'SN_MAIN' ? 'mainnet' : get('PROFILE') === 'full' ? 'full' : 'quick')!;
if (!['quick', 'full', 'mainnet'].includes(contractProfile)) throw new Error(`CONTRACT_PROFILE must be quick, full or mainnet, not ${contractProfile}`);
const mainnet = chain === 'SN_MAIN' || contractProfile === 'mainnet';
if ((chain !== 'SN_SEPOLIA' || mainnet) && get('ALLOW_MAINNET') !== 'yes') throw new Error(`refusing to deploy on ${chain}${mainnet ? ' with the mainnet profile' : ''}: set ALLOW_MAINNET=yes`);
// A mainnet env file that points at a Sepolia RPC would otherwise deploy the quick profile there.
if (chain === 'SN_SEPOLIA' && !mainnet && get('ALLOW_MAINNET') === 'yes') throw new Error(`ALLOW_MAINNET=yes but RPC_URL is on SN_SEPOLIA: point RPC_URL at a mainnet node, or remove ALLOW_MAINNET for a Sepolia deploy`);
console.log(`network ${chain}, deployer ${address}, env file ${envName}`);
const engineProfile = mainnet ? get('ENGINE_PROFILE', 'quick')! : get('ENGINE_PROFILE', get('PROFILE') === 'full' ? 'full' : 'quick')!;
if (!['quick', 'full'].includes(engineProfile)) throw new Error(`ENGINE_PROFILE must be quick or full, not ${engineProfile}`);

let fate: string;
let treasury: string;
if (mainnet) {
  // Fate is a hot key on the VPS and the owner key never leaves the owner's PC,
  // so they must be different accounts. Nothing defaults to the deployer here.
  const f = get('FATE_ADDRESS');
  const t = get('TREASURY_ADDRESS');
  if (!f) throw new Error('mainnet: set FATE_ADDRESS (create Fate on the VPS with ROLE=fate node scripts/new-account.ts)');
  if (same(f, address)) throw new Error('mainnet: FATE_ADDRESS must not be the deployer (owner) account');
  if (!t) throw new Error('mainnet: set TREASURY_ADDRESS explicitly');
  if (same(t, address) && get('ALLOW_OWNER_TREASURY') !== 'yes') throw new Error('mainnet: TREASURY_ADDRESS is the deployer; set ALLOW_OWNER_TREASURY=yes if that is intended');
  fate = f;
  treasury = t;
} else {
  fate = get('FATE_ADDRESS', address)!;
  treasury = get('TREASURY_ADDRESS', address)!; // only the first one, the owner can change it with set_treasury
}

const H = 3600;
// Prices in basis points of the room's entry fee: passes 0.2, 0.3, 0.4, 0.5,
// 0.6 x fee; Lantern flat 0.3 x fee; Charm 0.3 and Mirror 0.4 x fee, the
// second of each kind costs double. Caps per player: 5 passes, 3 Lanterns, 2 Charms, 2 Mirrors.
const shop = { passBps: 2000, passStepBps: 1000, lanternBps: 3000, charmBps: 3000, mirrorBps: 4000, maxPasses: 5, maxLanterns: 3, maxCharms: 2, maxMirrors: 2 };
const delay = Number(get('RANDOMNESS_DELAY', '11'));
const cfg =
  contractProfile === 'quick'
    ? { minFee: 1, maxFee: 100, floor: Number(get('MIN_PLAYERS', '4')), cap: Number(get('MAX_PLAYERS', '40')), live: 8, lead: 6 * H, challenge: 600, cancelGrace: 6 * H, stall: 2 * H, bidFrom: 60, bidTo: 180, revealTo: 270, delay }
    : contractProfile === 'full'
      ? { minFee: 10, maxFee: 1000, floor: 50, cap: 200, live: 20, lead: 48 * H, challenge: 24 * H, cancelGrace: 24 * H, stall: 6 * H, bidFrom: 12 * H, bidTo: 17 * H, revealTo: 19 * H, delay }
      : // Mainnet launch: max_live_rounds 0 means only the owner and Fate open rooms;
        // players can be let in later with set_room_bounds.
        { minFee: 50, maxFee: 100, floor: 4, cap: 12, live: 0, lead: 7 * 24 * H, challenge: 12 * H, cancelGrace: 2 * H, stall: 2 * H, bidFrom: 120, bidTo: 360, revealTo: 540, delay: 11 };
const treasuryBps = 1000; // must equal the engine's treasury share

console.log(`contract profile ${contractProfile}, engine profile ${engineProfile}. Config to deploy:
  owner                ${address}
  fate                 ${fate}
  token                ${STRK}
  treasury             ${treasury}
  entry fee            ${cfg.minFee} to ${cfg.maxFee} STRK
  players              ${cfg.floor} to ${cfg.cap}
  max live rounds      ${cfg.live}${cfg.live === 0 ? ' (only the owner and Fate open rooms)' : ''}
  max lobby lead       ${cfg.lead} s
  shop (bps of fee)    pass ${shop.passBps} +${shop.passStepBps}, lantern ${shop.lanternBps}, charm ${shop.charmBps}, mirror ${shop.mirrorBps}
  shop caps            passes ${shop.maxPasses}, lanterns ${shop.maxLanterns}, charms ${shop.maxCharms}, mirrors ${shop.maxMirrors}
  treasury bps         ${treasuryBps}
  challenge window     ${cfg.challenge} s
  cancel grace         ${cfg.cancelGrace} s
  stall timeout        ${cfg.stall} s
  antidote windows     ${cfg.bidFrom} / ${cfg.bidTo} / ${cfg.revealTo} s after open
  randomness delay     ${cfg.delay} blocks`);
if (mainnet) {
  const fateLive = await provider.getClassHashAt(fate).then(() => true, () => false);
  if (!fateLive) console.log('note: the Fate account is not deployed yet; deploy it on the VPS (fund it, then run ROLE=fate node scripts/new-account.ts again in the mainnet checkout) before starting the server.');
}

// 1. The deployer account itself.
const deployed = await provider.getClassHashAt(address).then(() => true, () => false);
const bal = await balance(address);
console.log(`STRK balance ${Number(bal / 10n ** 15n) / 1000}`);
// process.exit right after RPC calls can crash Node on Windows, so the script ends by control flow.
if (mainnet && get('CONFIRM') !== 'yes') {
  console.log('Nothing sent. Check every line above, then run again with CONFIRM=yes to deploy.');
  process.exitCode = 1;
} else {
  if (!deployed) {
    if (bal === 0n) throw new Error(`fund the deployer address with ${chain === 'SN_SEPOLIA' ? 'Sepolia ' : ''}STRK first`);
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

  const u = (x: number) => {
    const v = uint256.bnToUint256(strk(x));
    return [v.low, v.high];
  };
  // The constructor takes Config as one struct; these felts follow its field order exactly.
  const calldata = [
    address, // owner
    fate,
    STRK, // token
    treasury, // treasury: only the first one, the owner can change it with set_treasury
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
    treasuryBps, // treasury_bps, must equal the engine's treasury share
    cfg.challenge, // challenge_seconds
    cfg.cancelGrace, // cancel_grace
    cfg.stall, // stall_timeout
    cfg.bidFrom, // antidote_commit_start (seconds after the round opens)
    cfg.bidTo, // antidote_commit_end
    cfg.revealTo, // antidote_reveal_end
    cfg.delay, // randomness_delay, at least 11
  ].map((x) => num.toHex(x));

  const dep = await account.deployContract({ classHash: decl.class_hash, constructorCalldata: calldata });
  await provider.waitForTransaction(dep.transaction_hash);
  const block = await provider.getBlockNumber();
  console.log(`CurseGame deployed at ${dep.contract_address} (${dep.transaction_hash})`);

  const common = {
    MODE: 'starknet',
    GAME_ADDRESS: dep.contract_address,
    FATE_ADDRESS: fate,
    TOKEN_ADDRESS: STRK,
    START_BLOCK: String(block - 5),
    // The server refuses to start on any other chain.
    EXPECT_CHAIN: chain,
    // The server's engine fuses follow this profile.
    PROFILE: engineProfile,
  };
  if (mainnet) {
    // Fate's key, MASTER_SECRET and FATE_RECEIPT_KEY are created on the VPS and never written here.
    saveEnv({
      ...common,
      EPOCH_MS: '60000',
      AUTO_ROUNDS: '0',
      HOUSE_FILL: '0',
      ...(chain === 'SN_MAIN' ? { EXPLORER_URL: 'https://voyager.online' } : {}),
    });
  } else {
    saveEnv({
      ...common,
      ...(same(fate, address) ? { FATE_PRIVATE_KEY: priv } : {}),
      // Fate's own secrets: the round secret root and the key that signs receipts.
      ...(get('MASTER_SECRET') ? {} : { MASTER_SECRET: '0x' + randomBytes(31).toString('hex') }),
      ...(get('FATE_RECEIPT_KEY') ? {} : { FATE_RECEIPT_KEY: stark.randomAddress() }),
    });
  }
  console.log(`profile ${contractProfile}: fee ${cfg.minFee} to ${cfg.maxFee} STRK, ${cfg.floor} to ${cfg.cap} players, ${cfg.live} live rooms; engine profile ${engineProfile}`);
  if (mainnet) {
    console.log(`${envName} updated. Copy MODE, GAME_ADDRESS, FATE_ADDRESS, TOKEN_ADDRESS, START_BLOCK, EXPECT_CHAIN, EPOCH_MS, AUTO_ROUNDS, HOUSE_FILL${chain === 'SN_MAIN' ? ', EXPLORER_URL' : ''} and PROFILE to the .env of the mainnet checkout on the VPS (not the Sepolia one). Never copy DEPLOYER_PRIVATE_KEY there.`);
    console.log(`Check the config with: ENV_FILE=${envName} node scripts/chain-status.ts`);
  } else {
    console.log(`${envName} updated. Check the config with: node scripts/chain-status.ts, then start the server with: npm run server`);
  }
}
