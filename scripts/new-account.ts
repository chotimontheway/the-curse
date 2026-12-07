// Creates a fresh Starknet account key for Sepolia and stores it in .env.
// Prints only the address: fund it with Sepolia STRK, then run
// `node scripts/deploy.ts` which deploys the account and the game.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ec, hash, CallData, num, stark } from 'starknet';

// OpenZeppelin account class, declared on Sepolia and mainnet.
const OZ_ACCOUNT_CLASS = '0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
const existing = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
if (/^DEPLOYER_PRIVATE_KEY=/m.test(existing)) {
  const addr = existing.match(/^DEPLOYER_ADDRESS=(.*)$/m)?.[1];
  console.log(`.env already holds a deployer key. Address: ${addr}`);
  process.exit(0);
}

const priv = stark.randomAddress();
const pub = ec.starkCurve.getStarkKey(priv);
const address = num.toHex64(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, CallData.compile({ publicKey: pub }), 0));

const lines = [
  existing.trimEnd(),
  '# Sepolia deployer, created by scripts/new-account.ts. Never commit this file.',
  `DEPLOYER_ADDRESS=${address}`,
  `DEPLOYER_PRIVATE_KEY=${priv}`,
  `DEPLOYER_CLASS_HASH=${OZ_ACCOUNT_CLASS}`,
  existing.includes('RPC_URL=') ? '' : 'RPC_URL=https://starknet-sepolia.drpc.org',
  existing.includes('RPC_PUBLIC_URL=') ? '' : 'RPC_PUBLIC_URL=https://starknet-sepolia.drpc.org',
].filter(Boolean);
fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600 });
console.log(address);
