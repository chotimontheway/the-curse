// House players for a public demo on Sepolia. When at least one real player
// waits in a lobby that is short of the minimum, house wallets join so the
// round can start, then play through BotManager like any bot: public
// information plus their own private view only. After the round they claim
// their payout or refund. A daily cap keeps gas spending bounded. Each room
// is joined at its own entry fee, and only rooms whose minimum is at most
// maxMin are filled, so one big room cannot drain the house wallets.
// Never on mainnet: the constructor refuses SN_MAIN.
import fs from 'node:fs';
import path from 'node:path';
import { Account, RpcProvider, uint256 } from 'starknet';
import { normalizeAddress } from '@curse/protocol';
import type { ChainAdapter } from './chain.ts';
import type { RoundRunner } from './runner.ts';

export interface HouseWallet {
  priv: string;
  address: string;
}

interface HouseOptions {
  provider: RpcProvider;
  chain: ChainAdapter;
  gameAddress: string;
  tokenAddress: string;
  chainId: string;
  maxMin: number; // fill only rooms with minPlayers <= this
  wallets: HouseWallet[];
  stateFile: string;
  dailyRounds: number;
  log: (m: string) => void;
}

const DAY = 24 * 3600 * 1000;
const FEE_MARGIN = 3n * 10n ** 17n; // 0.3 STRK kept for gas

export class House {
  private o: HouseOptions;
  private busy = false;
  private filled: { id: string; at: number }[] = [];
  private settled = new Set<string>();
  private lastCollect = 0;
  readonly addresses: string[];

  constructor(o: HouseOptions) {
    if (o.chainId === 'SN_MAIN') throw new Error('house players are refused on mainnet');
    this.o = o;
    this.addresses = o.wallets.map((w) => normalizeAddress(w.address));
    if (fs.existsSync(o.stateFile)) {
      const s = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')) as { filled?: { id: string; at: number }[]; settled?: string[] };
      this.filled = s.filled ?? [];
      this.settled = new Set(s.settled ?? []);
    }
  }

  isHouse(addr: string): boolean {
    return this.addresses.includes(normalizeAddress(addr));
  }

  private save() {
    fs.mkdirSync(path.dirname(this.o.stateFile), { recursive: true });
    fs.writeFileSync(this.o.stateFile, JSON.stringify({ filled: this.filled.slice(-50), settled: [...this.settled].slice(-200) }, null, 2));
  }

  private account(w: HouseWallet) {
    return new Account({ provider: this.o.provider, address: w.address, signer: w.priv });
  }

  private async balance(addr: string): Promise<bigint> {
    const r = await this.o.provider.callContract({ contractAddress: this.o.tokenAddress, entrypoint: 'balanceOf', calldata: [addr] });
    return BigInt(r[0]) + (BigInt(r[1]) << 128n);
  }

  private async run(w: HouseWallet, calls: { contractAddress: string; entrypoint: string; calldata: string[] }[]) {
    const { transaction_hash } = await this.account(w).execute(calls);
    const rc = await this.o.provider.waitForTransaction(transaction_hash);
    if ('execution_status' in rc && rc.execution_status !== 'SUCCEEDED') throw new Error(`reverted ${transaction_hash}`);
    return transaction_hash;
  }

  // One step per call, so the main loop never waits on a long batch.
  async tick(runners: Iterable<RoundRunner>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const list = [...runners];
      for (const r of list) if (await this.fill(r)) return;
      if (Date.now() - this.lastCollect > 5 * 60_000) {
        this.lastCollect = Date.now();
        for (const r of list) await this.collect(r);
      }
    } catch (e) {
      this.o.log(`house: ${(e as Error).message.slice(0, 200)}`);
    } finally {
      this.busy = false;
    }
  }

  private async fill(r: RoundRunner): Promise<boolean> {
    const cr = r.chainInfo;
    if (!cr || r.phase !== 'lobby' || cr.status !== 'open') return false;
    const players = cr.players.map(normalizeAddress);
    const real = players.filter((a) => !this.isHouse(a));
    const need = cr.minPlayers - players.length;
    if (real.length === 0 || need <= 0) return false;
    if (cr.minPlayers > this.o.maxMin) return false;
    const entryFee = cr.entryFee;
    if (!this.filled.some((f) => f.id === r.roundId)) {
      const recent = this.filled.filter((f) => Date.now() - f.at < DAY).length;
      if (recent >= this.o.dailyRounds) return false;
    }
    for (const w of this.o.wallets) {
      if (players.includes(normalizeAddress(w.address))) continue;
      if ((await this.balance(w.address)) < entryFee + FEE_MARGIN) continue;
      const fee = uint256.bnToUint256(entryFee);
      const tx = await this.run(w, [
        { contractAddress: this.o.tokenAddress, entrypoint: 'approve', calldata: [this.o.gameAddress, String(fee.low), String(fee.high)] },
        { contractAddress: this.o.gameAddress, entrypoint: 'join', calldata: [r.roundId] },
      ]);
      if (!this.filled.some((f) => f.id === r.roundId)) this.filled.push({ id: r.roundId, at: Date.now() });
      this.save();
      this.o.log(`house: ${w.address} joined round ${r.roundId} (${tx})`);
      await this.o.chain.getRound(r.roundId, 0).catch(() => null);
      return true;
    }
    this.o.log(`house: no funded wallet left to fill round ${r.roundId}`);
    return false;
  }

  private async collect(r: RoundRunner): Promise<void> {
    if (this.settled.has(r.roundId)) return;
    if (r.phase !== 'ended' && r.phase !== 'cancelled') return;
    const cr = r.chainInfo;
    if (!cr) return;
    const mine = this.o.wallets.filter((w) => cr.players.map(normalizeAddress).includes(normalizeAddress(w.address)));
    let pending = false;
    for (const w of mine) {
      const pc = await this.o.chain.playerChain(r.roundId, w.address);
      if (pc.claimed) continue;
      if (cr.status === 'cancelled') {
        if (pc.paid > 0n) this.o.log(`house: ${w.address} refund round ${r.roundId} (${await this.run(w, [{ contractAddress: this.o.gameAddress, entrypoint: 'claim_refund', calldata: [r.roundId] }])})`);
      } else if (pc.payout > 0n) {
        if ((await this.o.chain.now()) < cr.finalizeAfter) {
          pending = true;
          continue;
        }
        this.o.log(`house: ${w.address} claimed round ${r.roundId} (${await this.run(w, [{ contractAddress: this.o.gameAddress, entrypoint: 'claim', calldata: [r.roundId] }])})`);
      }
    }
    if (!pending) {
      this.settled.add(r.roundId);
      this.save();
    }
  }
}

export function loadHouseWallets(file: string): HouseWallet[] {
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { priv: string; address: string }[];
  return raw.map((w) => ({ priv: w.priv, address: w.address }));
}
