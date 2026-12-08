import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootError, chainDefaults, stampConsole } from '../src/boot.ts';
import { readyToStart } from '../src/runner.ts';
import { roundCreatedId } from '../src/starknet-chain.ts';
import { treasuryDue, treasuryClosed, TreasuryKeeper } from '../src/treasury.ts';
import type { ChainAdapter, ChainRound } from '../src/chain.ts';
import { hash } from 'starknet';

const at = (iso: string) => Date.parse(iso) / 1000;
test('bootError: EXPECT_CHAIN must match, mainnet needs EPOCH_MS and PROFILE', () => {
  assert.equal(bootError({ chainId: 'SN_SEPOLIA' }), null);
  assert.equal(bootError({ chainId: 'SN_SEPOLIA', expectChain: 'SN_SEPOLIA' }), null);
  assert.match(bootError({ chainId: 'SN_SEPOLIA', expectChain: 'SN_MAIN' })!, /EXPECT_CHAIN is SN_MAIN but the RPC answers SN_SEPOLIA/);
  assert.match(bootError({ chainId: 'SN_MAIN', expectChain: 'SN_SEPOLIA', epochMs: '60000', profile: 'quick' })!, /EXPECT_CHAIN/);
  assert.match(bootError({ chainId: 'SN_MAIN' })!, /EPOCH_MS and PROFILE/);
  assert.match(bootError({ chainId: 'SN_MAIN', epochMs: '60000' })!, /PROFILE/);
  assert.match(bootError({ chainId: 'SN_MAIN', profile: 'quick' })!, /EPOCH_MS/);
  assert.equal(bootError({ chainId: 'SN_MAIN', expectChain: 'SN_MAIN', epochMs: '60000', profile: 'quick' }), null);
  // MODE missing on a mainnet box falls back to local: EXPECT_CHAIN stops it.
  assert.match(bootError({ chainId: 'LOCAL', expectChain: 'SN_MAIN' })!, /EXPECT_CHAIN is SN_MAIN but the server runs in local mode. Check MODE/);
  assert.equal(bootError({ chainId: 'LOCAL' }), null);
});

test('chainDefaults: careful on mainnet, unchanged elsewhere', () => {
  assert.deepEqual(chainDefaults('SN_MAIN'), { autoRounds: '0', startWhenFull: '0', fateWarnStrk: '60', fateMinStrk: '30', explorer: 'https://voyager.online' });
  for (const id of ['SN_SEPOLIA', 'LOCAL']) {
    assert.deepEqual(chainDefaults(id), { autoRounds: '1', startWhenFull: '1', fateWarnStrk: '5', fateMinStrk: '1', explorer: 'https://sepolia.voyager.online' });
  }
});

test('readyToStart: a full room waits for its start time unless startWhenFull', () => {
  const start = 1000;
  // Not enough players: never.
  assert.equal(readyToStart(3, 4, 12, start, start + 10, true), false);
  // Minimum reached and the time has come: both settings.
  assert.equal(readyToStart(4, 4, 12, start, start, true), true);
  assert.equal(readyToStart(4, 4, 12, start, start, false), true);
  // Minimum reached, before the time, not full: wait.
  assert.equal(readyToStart(11, 4, 12, start, start - 1, true), false);
  // Full before the time: today's behaviour starts, the posted time holds otherwise.
  assert.equal(readyToStart(12, 4, 12, start, start - 500, true), true);
  assert.equal(readyToStart(12, 4, 12, start, start - 500, false), false);
  assert.equal(readyToStart(12, 4, 12, start, start, false), true);
});

test('roundCreatedId ignores RoomBoundsSet and other events', () => {
  const game = '0x123';
  const rc = {
    events: [
      // RoomBoundsSet has no key fields: keys = [selector].
      { from_address: game, keys: [hash.getSelectorFromName('RoomBoundsSet')], data: ['0x1', '0x0'] },
      { from_address: game, keys: [hash.getSelectorFromName('Purchased'), '0x7'] },
      { from_address: '0x456', keys: [hash.getSelectorFromName('RoundCreated'), '0x9'] },
      { from_address: game, keys: [hash.getSelectorFromName('RoundCreated'), '0x2a'] },
    ],
  };
  assert.equal(roundCreatedId(rc, game), '42');
  assert.equal(roundCreatedId({ events: [rc.events[0]] }, game), null);
});

test('stampConsole prefixes lines with an ISO UTC time', () => {
  const orig = console.log;
  const seen: unknown[][] = [];
  console.log = (...a: unknown[]) => {
    seen.push(a);
  };
  try {
    stampConsole(() => new Date('2026-12-08T01:02:03.000Z'));
    console.log('[chain] hello', 5);
    console.log({ x: 1 });
  } finally {
    console.log = orig;
  }
  assert.deepEqual(seen, [['2026-12-08T01:02:03.000Z [chain] hello', 5], ['2026-12-08T01:02:03.000Z', { x: 1 }]]);
});

test('treasuryDue: a result round after its challenge window and margin, not claimed yet', () => {
  const r = { status: 'result' as const, finalizeAfter: 1000, treasuryClaimed: false };
  assert.equal(treasuryDue(r, 1029, 30), false);
  assert.equal(treasuryDue(r, 1030, 30), true);
  assert.equal(treasuryDue({ ...r, treasuryClaimed: true }, 5000, 30), false);
  assert.equal(treasuryDue({ ...r, status: 'frozen' }, 5000, 30), false);
  assert.equal(treasuryDue({ ...r, status: 'playing' }, 5000, 30), false);
  assert.equal(treasuryClosed({ ...r, status: 'cancelled' }), true);
  assert.equal(treasuryClosed({ ...r, treasuryClaimed: true }), true);
  assert.equal(treasuryClosed(r), false);
});

// A fake chain for TreasuryKeeper: chain time 10_000, claims recorded, failures on demand.
function fakeTreasuryChain(o: { failClaims?: boolean; forfeits?: bigint } = {}) {
  const claimed: string[] = [];
  let forfeitClaims = 0;
  let forfeits = o.forfeits ?? 0n;
  const closed = new Set<string>();
  const chain = {
    now: async () => 10_000,
    getRound: async (id: string) => ({ status: 'result', finalizeAfter: 5_000, treasuryClaimed: closed.has(id) }),
    claimTreasury: async (id: string) => {
      if (o.failClaims) throw new Error('rpc down');
      claimed.push(id);
    },
    forfeits: async () => forfeits,
    claimForfeits: async () => {
      forfeitClaims++;
      forfeits = 0n;
    },
  } as unknown as ChainAdapter;
  return { chain, claimed, closed, forfeitClaims: () => forfeitClaims, setForfeits: (v: bigint) => (forfeits = v) };
}
const finished = (id: string, c: Partial<ChainRound>) => ({ roundId: id, chainInfo: { status: 'result', finalizeAfter: 5_000, treasuryClaimed: false, ...c } as ChainRound });

test('TreasuryKeeper claims due rounds once, skips the rest, and claims forfeits', async () => {
  const f = fakeTreasuryChain({ forfeits: 7n });
  const k = new TreasuryKeeper({ chain: f.chain, auto: true });
  const rounds = [
    finished('1', {}),
    finished('2', { treasuryClaimed: true }),
    finished('3', { status: 'cancelled' }),
    finished('4', { finalizeAfter: 9_990 }), // window ends too recently (margin)
    finished('5', { status: 'playing' }),
    { roundId: '6', chainInfo: null },
  ];
  await k.tick(rounds, false);
  assert.deepEqual(f.claimed, ['1']);
  assert.equal(f.forfeitClaims(), 1);
  // The chain view may lag after the claim: no second claim.
  await k.tick(rounds, false);
  assert.deepEqual(f.claimed, ['1']);
  assert.deepEqual(k.pending(false), []);
  assert.equal(k.forfeitsPending(false), false);
});

test('TreasuryKeeper leaves claims to the owner page when off, when Fate is low, or after a failure', async () => {
  const off = new TreasuryKeeper({ chain: fakeTreasuryChain({ forfeits: 3n }).chain, auto: false });
  await off.tick([finished('9', {}), finished('10', {})], false);
  assert.deepEqual(off.pending(false), ['9', '10']);
  assert.equal(off.forfeitsPending(false), true);

  const low = fakeTreasuryChain();
  const lowK = new TreasuryKeeper({ chain: low.chain, auto: true });
  await lowK.tick([finished('1', {})], true);
  assert.deepEqual(low.claimed, []);
  assert.deepEqual(lowK.pending(true), ['1']);

  const bad = fakeTreasuryChain({ failClaims: true });
  const badK = new TreasuryKeeper({ chain: bad.chain, auto: true });
  await badK.tick([finished('1', {})], false);
  assert.deepEqual(badK.pending(false), ['1']);
  // Claimed elsewhere (the owner page): the next chain read closes it.
  await badK.tick([finished('1', { treasuryClaimed: true })], false);
  assert.deepEqual(badK.pending(false), []);
});

test('TreasuryKeeper.refresh drops claims made elsewhere before the owner page sees them', async () => {
  const f = fakeTreasuryChain({ forfeits: 4n });
  const k = new TreasuryKeeper({ chain: f.chain, auto: false });
  await k.tick([finished('1', {}), finished('2', {})], false);
  assert.deepEqual(k.pending(false), ['1', '2']);
  assert.equal(k.forfeitsPending(false), true);
  // The owner's last transaction claimed round 1 and the forfeits; the runners' view still lags.
  f.closed.add('1');
  f.setForfeits(0n);
  await k.refresh(false);
  assert.deepEqual(k.pending(false), ['2']);
  assert.equal(k.forfeitsPending(false), false);
  // A round whose runner is gone is no longer listed.
  await k.tick([finished('3', {})], false);
  assert.deepEqual(k.pending(false), ['3']);
});
