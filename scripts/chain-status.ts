// Prints the deployed contract config, the room bounds and the rounds, read through the same adapter the server uses.
// ENV_FILE picks the env file (relative to the repo root, default .env).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcProvider } from 'starknet';
import { StarknetChain } from '../packages/server/src/starknet-chain.ts';
const env: Record<string,string> = {};
for (const l of fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', process.env.ENV_FILE || '.env'),'utf8').split(/\r?\n/)) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) env[m[1]] = m[2]; }
const c = new StarknetChain({ provider: new RpcProvider({ nodeUrl: env.RPC_URL }), gameAddress: env.GAME_ADDRESS, fateAddress: env.FATE_ADDRESS, fatePrivateKey: env.FATE_PRIVATE_KEY, startBlock: Number(env.START_BLOCK) });
const cfg = await c.init();
console.log(c.chainId, JSON.stringify(cfg, (_k, v) => typeof v === 'bigint' ? v.toString() : v));
console.log('rooms', JSON.stringify(await c.rooms(0), (_k, v) => typeof v === 'bigint' ? v.toString() : v));
const ids = await c.listRoundIds();
console.log('rounds', ids);
// Each room's own fee and size (the last 10).
for (const id of ids.slice(-10)) {
  const r = await c.getRound(id, 0).catch(() => null);
  if (r) console.log(`  round ${id}: ${r.status}, ${Number(r.entryFee / 10n ** 15n) / 1000} STRK, ${r.players.length} of ${r.minPlayers} to ${r.maxPlayers} players, creator ${r.creator}`);
}
