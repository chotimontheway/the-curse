// Prints the deployed contract config and its rounds, read through the same adapter the server uses.
import fs from 'node:fs';
import { RpcProvider } from 'starknet';
import { StarknetChain } from '../packages/server/src/starknet-chain.ts';
const env: Record<string,string> = {};
for (const l of fs.readFileSync(new URL('../.env', import.meta.url),'utf8').split(/\r?\n/)) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2]; }
const c = new StarknetChain({ provider: new RpcProvider({ nodeUrl: env.RPC_URL }), gameAddress: env.GAME_ADDRESS, fateAddress: env.FATE_ADDRESS, fatePrivateKey: env.FATE_PRIVATE_KEY, startBlock: Number(env.START_BLOCK) });
const cfg = await c.init();
console.log(c.chainId, JSON.stringify(cfg, (_k, v) => typeof v === 'bigint' ? v.toString() : v));
console.log('rounds', await c.listRoundIds());
