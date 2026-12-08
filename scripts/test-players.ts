// Test players for Sepolia: real OpenZeppelin accounts funded by the deployer.
//   node scripts/test-players.ts setup [count]   create, fund and deploy accounts
//   node scripts/test-players.ts sweep [keep]     send each player's STRK back to the deployer
//   node scripts/test-players.ts create [fee] [min] [max] [startIn]
//                                                player 0 creates a room (fee in STRK, start in
//                                                seconds) and joins it automatically
//   node scripts/test-players.ts join <round>    every other player pays the room's entry fee
//   node scripts/test-players.ts play <round>    sign in and play through the server API
// Keys live in data/test-players.json (gitignored). Sepolia only. ENV_FILE picks the env file (default .env).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Account, RpcProvider, CallData, ec, hash, num, stark, uint256, shortString } from 'starknet';
import { actionHash } from '@curse/engine';
import type { Action } from '@curse/engine';
import { sessionTypedData, signHash, publicKeyOf, starkKeyOf, readMessageHash, actionMessageHash } from '@curse/protocol';
import { roundCreatedId } from '../packages/server/src/starknet-chain.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env: Record<string, string> = {};
for (const l of fs.readFileSync(path.resolve(root, process.env.ENV_FILE || '.env'), 'utf8').split(/\r?\n/)) {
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
const strkOf = (w: bigint) => Number(w / 10n ** 15n) / 1000;
// "1.5" -> wei, exactly.
const parseStrk = (x: string) => {
  const m = x.trim().match(/^(\d+)(?:\.(\d{1,18}))?$/);
  if (!m) throw new Error(`bad STRK amount ${x}`);
  return BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? '').padEnd(18, '0') || '0');
};
const gameView = async (entrypoint: string, calldata: (string | number)[]) => (await provider.callContract({ contractAddress: GAME, entrypoint, calldata: calldata.map((x) => num.toHex(x)) })).map((x) => BigInt(x));
// get_round felts: ... antidote_void [25], entry_fee [26..27], min_players [28], max_players [29], creator [30].
const roomOf = async (round: string) => {
  const r = await gameView('get_round', [round]);
  if (r.length < 31) throw new Error('get_round is too short: is GAME_ADDRESS a v2 contract?');
  return { fee: r[26] + (r[27] << 128n), minPlayers: Number(r[28]), maxPlayers: Number(r[29]), creator: num.toHex(r[30]) };
};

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
} else if (cmd === 'create') {
  // Player 0 creates the room: approve the fee and create_round in one multicall.
  const [, feeArg, minArg, maxArg, startArg] = process.argv.slice(2);
  const p = load()[0];
  if (!p) throw new Error('run setup first');
  const fee = parseStrk(feeArg ?? '1');
  const minPlayers = Number(minArg ?? '4');
  const maxPlayers = Number(maxArg ?? String(Math.max(minPlayers, 8)));
  const block = (await provider.getBlockWithTxHashes('latest')) as { timestamp?: number };
  const startTime = Number(block.timestamp ?? Math.floor(Date.now() / 1000)) + Number(startArg ?? '600');
  const { transaction_hash } = await acct(p).execute([
    { contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(fee)] },
    { contractAddress: GAME, entrypoint: 'create_round', calldata: [num.toHex(startTime), ...u256(fee), num.toHex(minPlayers), num.toHex(maxPlayers)] },
  ]);
  const rc = (await provider.waitForTransaction(transaction_hash)) as unknown as { execution_status?: string; revert_reason?: string; events?: { from_address?: string; keys?: string[] }[] };
  if (rc.execution_status && rc.execution_status !== 'SUCCEEDED') throw new Error(`create_round reverted: ${rc.revert_reason ?? 'unknown'} (${transaction_hash})`);
  const id = roundCreatedId(rc, GAME);
  console.log(`room ${id ?? '(id not found in the receipt)'} created by ${p.address}: ${strkOf(fee)} STRK, ${minPlayers} to ${maxPlayers} players, starts at ${startTime} (${transaction_hash})`);
} else if (cmd === 'join') {
  const round = arg!;
  const { fee } = await roomOf(round);
  console.log(`room ${round}: entry fee ${strkOf(fee)} STRK`);
  for (const p of load()) {
    // The creator joined when creating the room; joining again would revert.
    const st = await gameView('player_stats', [round, p.address]);
    if (st[0] !== 0n) {
      console.log(`already in ${p.address}`);
      continue;
    }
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
  const price = async (entrypoint: string, calldata: (string | number)[]) => {
    const o = await gameView(entrypoint, calldata);
    return o[0] + (o[1] << 128n);
  };
  const info = await api('info');
  const t = info.timing;
  // Bids and deposits scale with the room's own fee: bids 0.3x and 0.5x, deposit 1x.
  const roomFee = (await roomOf(round)).fee;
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
        for (const [k, bidBps] of [[2, 3000n], [3, 5000n]] as const) {
          const p = players[k];
          if (!p || !g.players[k]?.alive) continue;
          if (!p.bid && now >= c.openTime + t.antidoteCommitStart + 5 && now < c.openTime + t.antidoteCommitEnd - 20) {
            p.bid = (roomFee * bidBps) / 10000n;
            p.salt = stark.randomAddress();
            const u = uint256.bnToUint256(p.bid);
            const h = num.toHex(hash.computePoseidonHashOnElements([u.low, u.high, p.salt, p.address]));
            const deposit = roomFee; // 1x the fee, more than the bid, so the bid stays hidden
            if (!(await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(deposit)] }, { contractAddress: GAME, entrypoint: 'antidote_commit', calldata: [round, h, ...u256(deposit)] }], `player ${k} seals a ${strkOf(p.bid)} STRK bid with a ${strkOf(deposit)} STRK deposit`))) p.bid = 0n;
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
          boughtPass = await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(cost)] }, { contractAddress: GAME, entrypoint: 'buy_passes', calldata: [round, 1] }], `player 0 buys a pass for ${strkOf(cost)} STRK`);
        }
        if (k === 1 && !boughtCharm && g.epoch >= 2 && v.charmsBought < (info.config?.maxCharms ?? 2)) {
          const cost = await price('item_price', [round, p.address, 1, 1]);
          boughtCharm = await send(p, [{ contractAddress: STRK, entrypoint: 'approve', calldata: [GAME, ...u256(cost)] }, { contractAddress: GAME, entrypoint: 'buy_item', calldata: [round, 1, 1] }], `player 1 buys a charm for ${Number(cost / 10n ** 15n) / 1000} STRK`);
        }
        // The Charm wards for several epochs: use it only when no ward is active.
        if (v.items.charm + credited('charm') > 0 && !v.charmActive && !(me.pending as Action[]).some((a) => a.t === 'useItem' && a.item === 'charm')) await act(p, g.epoch, { t: 'useItem', p: k, item: 'charm' }, `player ${k} uses a charm`);
        if (v.items.antidote + credited('antidote') > 0) await act(p, g.epoch, { t: 'useItem', p: k, item: 'antidote' }, `player ${k} drinks the antidote`);
        for (const n of (me.notes ?? []) as { epoch: number; note: { t: string; held?: boolean; from?: number } }[]) {
          if (n.epoch !== g.epoch - 1) continue;
          if (n.note.t === 'antidoteUsed') console.log(`  player ${k}: the antidote found ${n.note.held ? 'a curse' : 'nothing'} to lift`);
          if (n.note.t === 'mirrorUsed') console.log(`  player ${k}: the mirror bounced a pass from player ${n.note.from}`);
        }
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
  console.log('usage: node scripts/test-players.ts setup [count] | sweep [keep] | create [fee] [min] [max] [startIn] | join <round> | play <round>');
}
