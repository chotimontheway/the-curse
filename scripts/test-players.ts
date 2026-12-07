// Test players for Sepolia: real OpenZeppelin accounts funded by the deployer.
//   node scripts/test-players.ts setup [count]   create, fund and deploy accounts
//   node scripts/test-players.ts sweep [keep]     send each player's STRK back to the deployer
//   node scripts/test-players.ts join <round>    every player pays the entry fee
//   node scripts/test-players.ts play <round>    sign in and play through the server API
// Keys live in data/test-players.json (gitignored). Sepolia only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Account, RpcProvider, CallData, ec, hash, num, stark, uint256, shortString } from 'starknet';
import { actionHash } from '@curse/engine';
import type { Action } from '@curse/engine';
import { sessionTypedData, signHash, publicKeyOf, starkKeyOf, readMessageHash, actionMessageHash } from '@curse/protocol';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env: Record<string, string> = {};
for (const l of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2];
}
const get = (k: string, d?: string) => process.env[k] ?? env[k] ?? d;
const STRK = get('TOKEN_ADDRESS', '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d')!;
const GAME = get('GAME_ADDRESS')!;
const SERVER = get('SERVER_URL', `http://localhost:${get('PORT', '8820')}`)!;
const OZ = '0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f';
const provider = new RpcProvider({ nodeUrl: get('RPC_URL')! });
const deployer = new Account({ provider, address: get('DEPLOYER_ADDRESS')!, signer: get('DEPLOYER_PRIVATE_KEY')! });
const store = path.join(root, 'data', 'test-players.json');

interface P { priv: string; pub: string; address: string }
const load = (): P[] => (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : []);
const save = (ps: P[]) => {
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, JSON.stringify(ps, null, 2), { mode: 0o600 });
};
const acct = (p: P) => new Account({ provider, address: p.address, signer: p.priv });
const balance = async (a: string) => {
  const o = await provider.callContract({ contractAddress: STRK, entrypoint: 'balanceOf', calldata: [a] });
  return BigInt(o[0]) + (BigInt(o[1]) << 128n);
};
const u256 = (x: bigint) => {
  const v = uint256.bnToUint256(x);
  return [v.low, v.high];
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const chain = shortString.decodeShortString(await provider.getChainId());
if (chain !== 'SN_SEPOLIA') throw new Error('test players are for Sepolia only');
const [cmd, arg] = process.argv.slice(2);

if (cmd === 'setup') {
  const want = Number(arg ?? '8');
  const ps = load();
  while (ps.length < want) {
    const priv = stark.randomAddress();
    const pub = ec.starkCurve.getStarkKey(priv);
    ps.push({ priv, pub, address: num.toHex64(hash.calculateContractAddressFromHash(pub, OZ, CallData.compile({ publicKey: pub }), 0)) });
  }
  save(ps);
  const fund = BigInt(Math.round(Number(get('FUND_STRK', '4')) * 1000)) * 10n ** 15n;
  const needs = [];
  for (const p of ps) if ((await balance(p.address)) < fund / 2n) needs.push(p);
  if (needs.length) {
    const { transaction_hash } = await deployer.execute(needs.map((p) => ({ contractAddress: STRK, entrypoint: 'transfer', calldata: [p.address, ...u256(fund)] })));
    await provider.waitForTransaction(transaction_hash);
    console.log(`funded ${needs.length} players (${transaction_hash})`);
  }
  for (const p of ps) {
    const live = await provider.getClassHashAt(p.address).then(() => true, () => false);
    if (live) continue;
    const { transaction_hash } = await acct(p).deployAccount({ classHash: OZ, constructorCalldata: CallData.compile({ publicKey: p.pub }), addressSalt: p.pub });
    await provider.waitForTransaction(transaction_hash);
    console.log(`deployed ${p.address}`);
  }
  console.log(`${ps.length} test players ready`);
} else if (cmd === 'sweep') {
  // Send every player's STRK back to the deployer, keeping a little for the fee.
  const keep = BigInt(Math.round(Number(arg ?? '0.15') * 1000)) * 10n ** 15n;
  for (const p of load()) {
    const b = await balance(p.address);
    if (b <= keep) continue;
    try {
      const { transaction_hash } = await acct(p).execute([{ contractAddress: STRK, entrypoint: 'transfer', calldata: [deployer.address, ...u256(b - keep)] }]);
      await provider.waitForTransaction(transaction_hash);
      console.log(`swept ${Number((b - keep) / 10n ** 15n) / 1000} STRK from ${p.address}`);
    } catch (e) {
      console.log(`sweep failed for ${p.address}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  console.log(`deployer now holds ${Number((await balance(deployer.address)) / 10n ** 15n) / 1000} STRK`);
} else if (cmd === 'join') {
  const round = arg!;
  const cfg = await provider.callContract({ contractAddress: GAME, entrypoint: 'get_config', calldata: [] });
  const fee = BigInt(cfg[4]) + (BigInt(cfg[5]) << 128n);
  for (const p of load()) {
    try {
      const { transaction_hash } = await acct(p).execute([
        { contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(fee)] },
        { contractAddress: GAME, entrypoint: 'join', calldata: [num.toHex(round)] },
      ]);
      await provider.waitForTransaction(transaction_hash);
      console.log(`joined ${p.address}`);
    } catch (e) {
      console.log(`join failed for ${p.address}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
} else if (cmd === 'play') {
  // Plays a whole round through the server API like real players would, and
  // exercises the money paths on-chain: a pass and a charm bought mid-round,
  // two sealed Antidote bids (deposit above the bid), reveal, withdraw, claims.
  const round = arg!;
  const api = async (p: string, body?: unknown) => {
    const r = await fetch(`${SERVER}/api/${p}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? r.status);
    return j;
  };
  const send = async (p: P, calls: { contractAddress: string; entrypoint: string; calldata: (string | number | bigint)[] }[], what: string) => {
    try {
      const { transaction_hash } = await acct(p).execute(calls.map((c) => ({ ...c, calldata: c.calldata.map((x) => num.toHex(x)) })));
      const rc = (await provider.waitForTransaction(transaction_hash)) as unknown as { execution_status?: string; revert_reason?: string };
      if (rc.execution_status && rc.execution_status !== 'SUCCEEDED') throw new Error(rc.revert_reason ?? 'reverted');
      console.log(`  ${what}: ok ${transaction_hash}`);
      return true;
    } catch (e) {
      console.log(`  ${what}: FAILED ${(e as Error).message.slice(0, 200)}`);
      return false;
    }
  };
  const view = async (entrypoint: string, calldata: (string | number)[]) => (await provider.callContract({ contractAddress: GAME, entrypoint, calldata: calldata.map((x) => num.toHex(x)) })).map((x) => BigInt(x));
  const price = async (entrypoint: string, calldata: (string | number)[]) => {
    const o = await view(entrypoint, calldata);
    return o[0] + (o[1] << 128n);
  };
  const info = await api('info');
  const t = info.timing;
  const players = load().map((p) => ({ ...p, sess: stark.randomAddress(), acted: -1, nonce: Date.now(), bid: 0n, salt: '', revealed: false, withdrawn: false, claimed: false }));
  for (const p of players) {
    const pub = publicKeyOf(p.sess);
    const expires = Math.floor(Date.now() / 1000) + 3 * 24 * 3600;
    const td = sessionTypedData(info.chainId, round, starkKeyOf(pub), expires);
    const raw = (await acct(p).signMessage(td)) as unknown;
    const signature = Array.isArray(raw) ? raw.map((x) => num.toHex(x)) : [num.toHex((raw as { r: bigint }).r), num.toHex((raw as { s: bigint }).s)];
    await api(`rounds/${round}/session`, { player: p.address, sessionPublicKey: pub, expires, signature });
  }
  console.log(`${players.length} sessions ok`);
  const act = async (p: (typeof players)[number], epoch: number, action: Action, what: string) => {
    const nonce = ++p.nonce;
    const sig = signHash(actionMessageHash(round, epoch, nonce, actionHash(round, epoch, action)), p.sess);
    await api(`rounds/${round}/action`, { player: p.address, epoch, nonce, action, sig }).then(() => console.log(`  ${what}`), (e) => console.log(`  ${what} rejected: ${e.message}`));
  };
  let boughtPass = false;
  let boughtCharm = false;
  let snap: any;
  for (;;) {
    snap = await api(`rounds/${round}`);
    if (snap.phase === 'ended' || snap.phase === 'cancelled') break;
    const g = snap.game;
    const c = snap.chain;
    const now = Math.floor(Date.now() / 1000);
    if (g && snap.phase === 'open') {
      // Antidote: players 2 and 3 seal bids during the commit window, reveal in the reveal window.
      if (c.openTime && !c.gameOver) {
        for (const [k, bidStrk] of [[2, 0.3], [3, 0.5]] as const) {
          const p = players[k];
          if (!p || !g.players[k]?.alive) continue;
          if (!p.bid && now >= c.openTime + t.antidoteCommitStart + 5 && now < c.openTime + t.antidoteCommitEnd - 20) {
            p.bid = BigInt(Math.round(bidStrk * 1000)) * 10n ** 15n;
            p.salt = stark.randomAddress();
            const u = uint256.bnToUint256(p.bid);
            const h = num.toHex(hash.computePoseidonHashOnElements([u.low, u.high, p.salt, p.address]));
            const deposit = 10n ** 18n; // 1 STRK, more than the bid, so the bid stays hidden
            if (!(await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(deposit)] }, { contractAddress: GAME, entrypoint: 'antidote_commit', calldata: [round, h, ...u256(deposit)] }], `player ${k} seals a ${bidStrk} STRK bid with a 1 STRK deposit`))) p.bid = 0n;
          }
          if (p.bid && !p.revealed && now >= c.openTime + t.antidoteCommitEnd + 5 && now < c.openTime + t.antidoteRevealEnd - 10) {
            p.revealed = await send(p, [{ contractAddress: GAME, entrypoint: 'antidote_reveal', calldata: [round, ...u256(p.bid), p.salt] }], `player ${k} reveals`);
          }
        }
      }
      for (const p of players) {
        if (p.acted === g.epoch) continue;
        const ts = Date.now();
        const me = await api(`rounds/${round}/me`, { player: p.address, ts, sig: signHash(readMessageHash(round, ts), p.sess) }).catch(() => null);
        const v = me?.view;
        p.acted = g.epoch;
        if (!v?.alive) continue;
        const k = v.index;
        const pub = g.players[k];
        const listed = g.riskList?.includes(k);
        const credited = (kind: string) => (me.pending as Action[]).reduce((n, a) => n + (a.t === 'credit' && a.kind === kind ? a.qty : 0), 0);
        // Mid-round purchases, paid at the contract's current price.
        if (k === 0 && !boughtPass && g.epoch >= 1) {
          const cost = await price('pass_price', [round, p.address, 1]);
          boughtPass = await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(cost)] }, { contractAddress: GAME, entrypoint: 'buy_passes', calldata: [round, 1] }], `player 0 buys a pass for ${Number(cost / 10n ** 15n) / 1000} STRK`);
        }
        if (k === 1 && !boughtCharm && g.epoch >= 2) {
          const cost = await price('item_price', [round, p.address, 1, 1]);
          boughtCharm = await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(cost)] }, { contractAddress: GAME, entrypoint: 'buy_item', calldata: [round, 1, 1] }], `player 1 buys a charm for ${Number(cost / 10n ** 15n) / 1000} STRK`);
        }
        if (v.items.charm + credited('charm') > 0 && !(me.pending as Action[]).some((a) => a.t === 'useItem')) await act(p, g.epoch, { t: 'useItem', p: k, item: 'charm' }, `player ${k} uses a charm`);
        if (v.items.antidote + credited('antidote') > 0) await act(p, g.epoch, { t: 'useItem', p: k, item: 'antidote' }, `player ${k} drinks the antidote`);
        if (listed && pub.riskStreak >= 2 && v.passes + credited('pass') > 0 && v.cards.length) await act(p, g.epoch, { t: 'pass', p: k, target: v.cards[(g.epoch + k) % v.cards.length] }, `player ${k} passes`);
        if (!g.riskList && v.absenceN === null) await act(p, g.epoch, { t: 'setAbsence', p: k, n: 1 }, `player ${k} sets a standing order`);
      }
      console.log(`epoch ${g.epoch}: ${g.survivors} alive, ${g.cursesActive} curses, list ${g.riskList ? g.riskList.length : 'hidden'}, pot ${Number(BigInt(c.pool) / 10n ** 15n) / 1000} STRK`);
    } else {
      console.log(`phase ${snap.phase}`);
    }
    await sleep(6000);
  }
  console.log(`round ${round} ${snap.phase}`);
  if (snap.phase === 'ended') {
    // Wait for the challenge window, then everybody claims and bidders take back deposits.
    for (;;) {
      snap = await api(`rounds/${round}`);
      const c = snap.chain;
      if (c.status === 'result' && Math.floor(Date.now() / 1000) >= c.finalizeAfter + 5) break;
      console.log(`waiting for the challenge window (${Math.max(0, c.finalizeAfter - Math.floor(Date.now() / 1000))}s)`);
      await sleep(30000);
    }
    const amounts: string[] = snap.result.amounts;
    for (const [i, p] of players.entries()) {
      const idx = snap.game.players.findIndex((x: any) => BigInt(x.addr) === BigInt(p.address));
      if (idx >= 0 && BigInt(amounts[idx]) > 0n) await send(p, [{ contractAddress: GAME, entrypoint: 'claim', calldata: [round] }], `player ${i} claims ${Number(BigInt(amounts[idx]) / 10n ** 15n) / 1000} STRK`);
    }
  }
  for (const [i, p] of players.entries()) {
    if (p.bid) await send(p, [{ contractAddress: GAME, entrypoint: 'antidote_withdraw', calldata: [round] }], `player ${i} withdraws the antidote deposit`);
    if (snap.phase === 'cancelled') await send(p, [{ contractAddress: GAME, entrypoint: 'claim_refund', calldata: [round] }], `player ${i} claims a refund`);
  }
  for (const [i, p] of players.entries()) console.log(`player ${i} ${p.address} balance ${Number((await balance(p.address)) / 10n ** 15n) / 1000} STRK`);
} else {
  console.log('usage: node scripts/test-players.ts setup [count] | join <round> | play <round>');
}
