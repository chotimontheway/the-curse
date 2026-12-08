// Startup helpers: per-chain defaults, the guards that refuse a risky boot,
// and timestamps on every console line. Pure where possible, so tests can
// call them without a network.

export const MAINNET = 'SN_MAIN';

// Defaults that depend on the chain. Mainnet is careful by default: no
// automatic rooms, posted start times always hold, and a bigger gas reserve.
export function chainDefaults(chainId: string) {
  const main = chainId === MAINNET;
  return {
    autoRounds: main ? '0' : '1',
    startWhenFull: main ? '0' : '1',
    fateWarnStrk: main ? '60' : '5',
    fateMinStrk: main ? '30' : '1',
    explorer: main ? 'https://voyager.online' : 'https://sepolia.voyager.online',
  };
}

// Why the server must not start on this chain, or null when it may.
// expectChain: EXPECT_CHAIN. epochMs and profile: the raw env values, unset
// when missing (mainnet refuses the silent defaults).
export function bootError(o: { chainId: string; expectChain?: string; epochMs?: string; profile?: string }): string | null {
  if (o.expectChain && o.expectChain !== o.chainId) {
    const got = o.chainId === 'LOCAL' ? 'the server runs in local mode. Check MODE' : `the RPC answers ${o.chainId}. Check RPC_URL`;
    return `EXPECT_CHAIN is ${o.expectChain} but ${got}. Refusing to start.`;
  }
  if (o.chainId === MAINNET) {
    const missing = [o.epochMs ? null : 'EPOCH_MS', o.profile ? null : 'PROFILE'].filter((x) => x !== null);
    if (missing.length) return `${MAINNET} needs ${missing.join(' and ')} set explicitly (no defaults with real money). Refusing to start.`;
  }
  return null;
}

// Prefixes every console.log, console.warn and console.error line with an
// ISO UTC time. Safe to call more than once.
let stamped = false;
export function stampConsole(now: () => Date = () => new Date()): void {
  if (stamped) return;
  stamped = true;
  for (const k of ['log', 'warn', 'error'] as const) {
    const orig = console[k].bind(console);
    console[k] = (...args: unknown[]) => {
      const ts = now().toISOString();
      if (typeof args[0] === 'string') orig(`${ts} ${args[0]}`, ...args.slice(1));
      else orig(ts, ...args);
    };
  }
}
