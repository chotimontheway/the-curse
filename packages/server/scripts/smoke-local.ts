// Quick test against a running local server: a "human" creates a room with a
// dev wallet (and so joins it), signs a session, reads their private view and
// plays a few moves.
//   node packages/server/scripts/smoke-local.ts http://localhost:8821
import { stark, typedData, num } from 'starknet';
import { actionHash } from '@curse/engine';
import type { Action } from '@curse/engine';
import { sessionTypedData, signHash, publicKeyOf, starkKeyOf, actionMessageHash, readMessageHash } from '@curse/protocol';

const base = process.argv[2] ?? 'http://localhost:8821';
const api = async (path: string, body?: unknown) => {
  const res = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(`${path}: ${data.error}`);
  return data;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const walletKey = stark.randomAddress();
const walletPub = publicKeyOf(walletKey);
const me = starkKeyOf(walletPub);
const sessionKey = stark.randomAddress();
const sessionPub = publicKeyOf(sessionKey);

const info = await api('/api/info');
// Create a room at the minimum fee and size; the creator joins it as player 0.
const rooms = info.rooms;
const w = BigInt(rooms.minEntryFee);
const entryFee = `${w / 10n ** 18n}.${(w % 10n ** 18n).toString().padStart(18, '0')}`;
const minPlayers = rooms.minPlayersFloor;
const created = await api('/api/dev/create-room', { player: me, entryFee, minPlayers, maxPlayers: Math.min(rooms.maxPlayersCap, minPlayers * 2), startInSeconds: 10 });
const roundId = String(created.id);
const index = 0;
console.log('created room', roundId, 'and joined as index', index);

const expires = Math.floor(Date.now() / 1000) + 3600;
const td = sessionTypedData(info.chainId, roundId, starkKeyOf(sessionPub), expires);
const signature = signHash(typedData.getMessageHash(td, me), walletKey);
await api(`/api/rounds/${roundId}/session`, { player: me, sessionPublicKey: sessionPub, expires, signature, walletPublicKey: walletPub });
console.log('session ok');

const read = async () => {
  const ts = Date.now();
  return api(`/api/rounds/${roundId}/me`, { player: me, ts, sig: signHash(readMessageHash(roundId, ts), sessionKey) });
};
let nonce = 0;
const act = async (epoch: number, action: Action) => {
  nonce = Date.now();
  const sig = signHash(actionMessageHash(roundId, epoch, nonce, actionHash(roundId, epoch, action)), sessionKey);
  return api(`/api/rounds/${roundId}/action`, { player: me, epoch, nonce, action, sig });
};

// wait for the round to open
for (let i = 0; i < 60; i++) {
  const pub = await api(`/api/rounds/${roundId}`);
  if (pub.phase === 'open') break;
  await wait(1000);
}
let lastEpoch = -1;
for (let i = 0; i < 12; i++) {
  const pub = await api(`/api/rounds/${roundId}`);
  const mine = await read();
  if (pub.phase === 'open' && pub.game.epoch !== lastEpoch && mine.view?.alive) {
    lastEpoch = pub.game.epoch;
    const listed = pub.game.riskList?.includes(index);
    console.log(`epoch ${pub.game.epoch}: survivors ${pub.game.survivors}, listed=${listed}, passes=${mine.view.passes}, cards=${mine.view.cards}`);
    if (listed) {
      const out = await act(pub.game.epoch, { t: 'pass', p: index, target: mine.view.cards[0] });
      console.log('  passed blind, receipt', out.receipt.actionHash.slice(0, 12));
    }
    if (i === 2) {
      await api('/api/dev/buy', { roundId, player: me, kind: 'lantern', qty: 1, ts: Date.now(), sig: signHash(readMessageHash(roundId, Date.now()), sessionKey) }).catch((e) => console.log('  buy failed:', e.message));
    }
    if (i === 4 && mine.view.lanterns > 0) {
      const out = await act(pub.game.epoch, { t: 'lantern', p: index, target: index });
      console.log('  lantern on myself:', out.lantern);
    }
    try {
      await act(pub.game.epoch, { t: 'pass', p: index, target: 9999 });
    } catch (e) {
      console.log('  bad pass rejected as expected:', (e as Error).message);
    }
  }
  await wait(1500);
}
try {
  await act(0, { t: 'pass', p: index, target: 1 });
} catch (e) {
  console.log('stale epoch rejected:', (e as Error).message);
}
const final = await read();
console.log('notes:', final.notes.slice(-5).map((n: any) => `${n.epoch}:${n.note.t}`).join(' '), '| receipts:', final.receipts.length, '| prices:', final.prices && num.toHex(final.prices.passes));
