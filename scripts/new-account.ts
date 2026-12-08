// Creates a fresh Starknet account key and stores it in the env file
// (ENV_FILE, relative to the repo root, default .env). Prints only the address,
// never a key. An existing key is never overwritten.
//
// ROLE=deployer (default): the deployer, which becomes the contract owner. Fund
// it with STRK, then run `node scripts/deploy.ts`, which deploys the account and
// the game. Only the default .env gets the Sepolia RPC filled in when RPC_URL is
// missing; any other file (e.g. mainnet.env) must hold RPC_URL first.
//
// ROLE=fate: Fate's hot account, made on the VPS so its key never leaves it:
//   ROLE=fate ENV_FILE=.env node scripts/new-account.ts
// writes FATE_ADDRESS and FATE_PRIVATE_KEY, plus MASTER_SECRET and
// FATE_RECEIPT_KEY if they are missing. Give FATE_ADDRESS to the owner for the
// deploy, fund it with a little STRK for gas, then run the same command again:
// it deploys the account once it holds STRK. For mainnet run it in a separate
// checkout with a fresh .env, never in the Sepolia one: it refuses a file that
// holds DEPLOYER_PRIVATE_KEY (on Sepolia Fate is the deployer).
//
// The env file must be git-ignored (*.env is): the repo is public.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Account, RpcProvider, ec, hash, CallData, num, stark, shortString } from 'starknet';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`usage: [ENV_FILE=.env] [ROLE=deployer|fate] node scripts/new-account.ts
  deployer (default)  writes DEPLOYER_ADDRESS, DEPLOYER_PRIVATE_KEY, DEPLOYER_CLASS_HASH
  fate                writes FATE_ADDRESS, FATE_PRIVATE_KEY, and MASTER_SECRET, FATE_RECEIPT_KEY if missing;
                      run it again once the address holds STRK to deploy the account (needs RPC_URL);
                      refuses a file that holds DEPLOYER_PRIVATE_KEY (use a fresh .env in a mainnet checkout)
  A file other than .env must already hold RPC_URL, and must be git-ignored (e.g. mainnet.env).
  Prints addresses only. Existing keys are never overwritten.`);
  process.exit(0);
}

// OpenZeppelin account class, declared on Sepolia and mainnet.
const OZ_ACCOUNT_CLASS = '0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f';
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

const role = process.env.ROLE || 'deployer';
if (role !== 'deployer' && role !== 'fate') throw new Error(`ROLE must be deployer or fate, not ${role}`);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.resolve(root, process.env.ENV_FILE || '.env');
const envName = path.relative(root, envFile) || envFile;
const existing = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
// A key line with an empty value (as copied from .env.example) counts as unset.
const value = (k: string) => existing.match(new RegExp(`^[ \\t]*${k}[ \\t]*=[ \\t]*(\\S.*?)[ \\t\\r]*$`, 'm'))?.[1];
const isDefaultFile = envFile === path.join(root, '.env');

// The repo is public: refuse to put a key in a file git would commit (skipped
// when git is missing or the file is outside the repo).
const ignored = spawnSync('git', ['check-ignore', '-q', envFile], { cwd: root });
if (!ignored.error && ignored.status === 1) throw new Error(`${envName} is not git-ignored and would be committed with its keys; name it like mainnet.env (*.env is ignored)`);

// Fills empty KEY= lines in place and appends the rest under a comment.
function write(comment: string, values: [string, string][]) {
  let text = existing;
  const add: string[] = [];
  for (const [k, v] of values) {
    const re = new RegExp(`^[ \\t]*${k}[ \\t]*=[ \\t\\r]*$`, 'm');
    if (re.test(text)) text = text.replace(re, `${k}=${v}`);
    else add.push(`${k}=${v}`);
  }
  const lines = [text.trimEnd(), ...(add.length ? [comment, ...add] : [])].filter(Boolean);
  fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600 });
}

const newKey = () => {
  const priv = stark.randomAddress();
  const pub = ec.starkCurve.getStarkKey(priv);
  const address = num.toHex64(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, CallData.compile({ publicKey: pub }), 0));
  return { priv, address };
};

if (role === 'deployer') {
  if (value('DEPLOYER_PRIVATE_KEY')) {
    console.log(`${envName} already holds a deployer key. Address: ${value('DEPLOYER_ADDRESS')}`);
    process.exit(0);
  }
  // Only the Sepolia .env gets the Sepolia RPC by default; a mainnet file must not.
  if (!isDefaultFile && !value('RPC_URL')) throw new Error(`set RPC_URL in ${envName} first (a mainnet RPC for a mainnet file)`);
  const { priv, address } = newKey();
  write('# Deployer (contract owner), created by scripts/new-account.ts. Never commit this file.', [
    ['DEPLOYER_ADDRESS', address],
    ['DEPLOYER_PRIVATE_KEY', priv],
    ['DEPLOYER_CLASS_HASH', OZ_ACCOUNT_CLASS],
    ...(existing.includes('RPC_URL=') ? [] : ([['RPC_URL', 'https://starknet-sepolia.drpc.org']] as [string, string][])),
    ...(existing.includes('RPC_PUBLIC_URL=') ? [] : ([['RPC_PUBLIC_URL', 'https://starknet-sepolia.drpc.org']] as [string, string][])),
  ]);
  console.log(address);
  process.exit(0);
}

// ROLE=fate
// Fate's key must be made here, not taken from a file that also holds the owner
// key (the Sepolia .env, where Fate is the deployer).
if (value('DEPLOYER_PRIVATE_KEY')) throw new Error(`${envName} holds DEPLOYER_PRIVATE_KEY: Fate's key must not share a file with the owner key. Use a separate mainnet checkout with a fresh .env (not the Sepolia one) and run this there.`);
const hex = /^0x[0-9a-fA-F]{1,64}$/;
const deployerAddress = value('DEPLOYER_ADDRESS');
const fateAddress = value('FATE_ADDRESS');
if (deployerAddress && fateAddress && hex.test(deployerAddress) && hex.test(fateAddress) && BigInt(deployerAddress) === BigInt(fateAddress)) {
  throw new Error(`${envName} has FATE_ADDRESS equal to DEPLOYER_ADDRESS: that is the owner, not a Fate account. Use a separate mainnet checkout with a fresh .env.`);
}
// Placeholder text (e.g. a description left after KEY=) must never count as a secret.
for (const k of ['FATE_PRIVATE_KEY', 'MASTER_SECRET', 'FATE_RECEIPT_KEY']) {
  const v = value(k);
  if (v !== undefined && !hex.test(v)) throw new Error(`${k} in ${envName} is not a 0x hex value of at most 64 digits; clear the line to ${k}= and run this again to create a new one`);
}
const secrets: [string, string][] = [
  ...(value('MASTER_SECRET') ? [] : ([['MASTER_SECRET', '0x' + randomBytes(31).toString('hex')]] as [string, string][])),
  ...(value('FATE_RECEIPT_KEY') ? [] : ([['FATE_RECEIPT_KEY', stark.randomAddress()]] as [string, string][])),
];
if (!value('FATE_PRIVATE_KEY')) {
  if (value('FATE_ADDRESS')) throw new Error(`${envName} has FATE_ADDRESS but no FATE_PRIVATE_KEY: a new key would not match it. Clear FATE_ADDRESS first if you really want a new Fate.`);
  const { priv, address } = newKey();
  write('# Fate (hot account of the server), created by scripts/new-account.ts on this machine. Never commit or copy this file.', [['FATE_ADDRESS', address], ['FATE_PRIVATE_KEY', priv], ...secrets]);
  console.log(`Fate address ${address}`);
  console.log('Give it to the owner as FATE_ADDRESS for the deploy, send it a little STRK for gas, then run this command again to deploy the account.');
  process.exit(0);
}

if (secrets.length) {
  write('# Fate secrets, created by scripts/new-account.ts.', secrets);
  console.log(`added ${secrets.map(([k]) => k).join(' and ')} to ${envName}`);
}
const address = value('FATE_ADDRESS');
if (!address) throw new Error(`${envName} has FATE_PRIVATE_KEY but no FATE_ADDRESS`);
console.log(`${envName} already holds a Fate key. Address: ${address}`);
const priv = value('FATE_PRIVATE_KEY')!;
const pub = ec.starkCurve.getStarkKey(priv);
const derived = num.toHex64(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, CallData.compile({ publicKey: pub }), 0));
if (BigInt(derived) !== BigInt(address)) throw new Error('FATE_ADDRESS is not the OpenZeppelin account of FATE_PRIVATE_KEY; deploy it by hand');
const rpc = process.env.RPC_URL || value('RPC_URL');
if (!rpc) {
  console.log('Set RPC_URL to check or deploy the account.');
  process.exit(0);
}
// process.exit right after RPC calls can crash Node on Windows, so from here the script ends by control flow.
const provider = new RpcProvider({ nodeUrl: rpc });
const chain = shortString.decodeShortString(await provider.getChainId());
const live = await provider.getClassHashAt(address).then(() => true, () => false);
const out = live ? ['0x0', '0x0'] : await provider.callContract({ contractAddress: STRK, entrypoint: 'balanceOf', calldata: [address] });
const bal = BigInt(out[0]) + (BigInt(out[1]) << 128n);
if (live) {
  console.log(`the Fate account is deployed on ${chain}`);
} else if (bal === 0n) {
  console.log(`the Fate account is not deployed on ${chain} yet and holds no STRK: fund it, then run this again.`);
} else {
  const account = new Account({ provider, address, signer: priv });
  const { transaction_hash } = await account.deployAccount({ classHash: OZ_ACCOUNT_CLASS, constructorCalldata: CallData.compile({ publicKey: pub }), addressSalt: pub });
  await provider.waitForTransaction(transaction_hash);
  console.log(`Fate account deployed on ${chain}: ${address} (${transaction_hash})`);
}
