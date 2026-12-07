// Shop prices in wei, the same integer formulas the contract charges. Every
// price is basis points of the room's own entry fee, with one integer
// division at the end. LocalChain charges these and StarknetChain quotes them,
// so a quote always equals what the contract pulls.

export interface PriceBps {
  passBps: number;
  passStepBps: number;
  lanternBps: number;
  charmBps: number;
  mirrorBps: number;
}

const BPS = 10000n;
const big = (n: number) => BigInt(n);

// fee * sum_{j=0..qty-1}(pass_bps + step_bps * (bought + j)) / 10000
export function passesCost(fee: bigint, p: PriceBps, bought: number, qty: number): bigint {
  let sum = 0n;
  for (let j = 0; j < qty; j++) sum += big(p.passBps) + big(p.passStepBps) * big(bought + j);
  return (fee * sum) / BPS;
}

// fee * lantern_bps * qty / 10000
export function lanternsCost(fee: bigint, p: PriceBps, qty: number): bigint {
  return (fee * big(p.lanternBps) * big(qty)) / BPS;
}

// fee * bps * (2^(bought+qty) - 2^bought) / 10000
export function itemsCost(fee: bigint, p: PriceBps, item: 'charm' | 'mirror', bought: number, qty: number): bigint {
  const bps = big(item === 'charm' ? p.charmBps : p.mirrorBps);
  return (fee * bps * (2n ** big(bought + qty) - 2n ** big(bought))) / BPS;
}

// The contract's Night Market rounding: amount / 2, truncated.
export function discounted(amount: bigint, nightMarket: boolean): bigint {
  return nightMarket ? amount / 2n : amount;
}

const WEI = 10n ** 18n;

// "1.5" STRK -> wei, exactly. Rejects anything that is not a plain decimal
// with at most 18 fraction digits.
export function parseStrk(s: string): bigint {
  const t = String(s).trim();
  const m = t.match(/^(\d+)(?:\.(\d{1,18}))?$/);
  if (!m) throw new Error(`bad STRK amount "${s}"`);
  return BigInt(m[1]) * WEI + BigInt((m[2] ?? '').padEnd(18, '0') || '0');
}

// wei -> STRK as an exact decimal string ("1.5"), then as a number for the engine.
export function formatStrk(wei: bigint): string {
  const neg = wei < 0n;
  const w = neg ? -wei : wei;
  const whole = w / WEI;
  const frac = (w % WEI).toString().padStart(18, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}

export function strkNumber(wei: bigint): number {
  return Number(formatStrk(wei));
}
