import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, streamRound } from './api.ts';
import type { Info, PrivateSnapshot, PublicSnapshot, RoundListItem } from './api.ts';
import { devWallet, ensureSession, hasSession, clearSession, readAuth, starknetWallet, resetDevWallet } from './wallet.ts';
import type { Wallet } from './wallet.ts';
import { Logo } from './Sigil.tsx';
import { Lobby } from './Lobby.tsx';
import { RoundView } from './RoundView.tsx';
import { HowTo } from './HowTo.tsx';
import { shortAddr, setHouse } from './names.ts';

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'bad' | 'good';
}

function useHashRoute(): [string | null, (id: string | null) => void] {
  const read = () => {
    const m = location.hash.match(/^#\/round\/(\w+)/);
    return m ? m[1] : null;
  };
  const [id, setId] = useState<string | null>(read);
  useEffect(() => {
    const on = () => setId(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [id, (next) => (location.hash = next ? `#/round/${next}` : '#/')];
}

export function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [rounds, setRounds] = useState<RoundListItem[]>([]);
  const [roundId, go] = useHashRoute();
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [snap, setSnap] = useState<PublicSnapshot | null>(null);
  const [me, setMe] = useState<PrivateSnapshot | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [howTo, setHowTo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toastId = useRef(0);

  const toast = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5200);
  }, []);

  useEffect(() => {
    api.info().then((i) => {
      setHouse(i.houseAddresses ?? []);
      setInfo(i);
      if (i.mode === 'local') setWallet(devWallet());
    }).catch((e) => setError(`Cannot reach the game server: ${e.message}`));
  }, []);

  useEffect(() => {
    if (!info) return;
    const load = () => api.rounds().then(setRounds).catch(() => {});
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [info]);

  useEffect(() => {
    setSnap(null);
    setMe(null);
    if (!roundId) return;
    return streamRound(roundId, setSnap);
  }, [roundId]);

  const myIndex = useMemo(() => {
    if (!wallet || !snap) return -1;
    const players = snap.game?.players.map((p) => p.addr) ?? snap.chain?.players ?? [];
    return players.findIndex((a) => BigInt(a) === BigInt(wallet.address));
  }, [wallet, snap]);

  useEffect(() => {
    setSignedIn(!!(roundId && wallet && hasSession(roundId, wallet.address)));
  }, [roundId, wallet, myIndex]);

  const refreshMe = useCallback(async () => {
    if (!roundId || !wallet || !signedIn) return;
    if (!hasSession(roundId, wallet.address)) {
      // The session key expired in this browser: bring back the Sign in panel.
      setSignedIn(false);
      return;
    }
    try {
      setMe(await api.me(roundId, readAuth(roundId, wallet.address)));
    } catch (e) {
      const msg = (e as Error).message;
      if (/session|sign in/i.test(msg)) {
        // The server no longer knows this key (restart or expiry): forget it so Sign in makes a new one.
        clearSession(roundId, wallet.address);
        setSignedIn(false);
      }
    }
  }, [roundId, wallet, signedIn]);

  // Private view: refresh on every public change and every few seconds.
  useEffect(() => {
    void refreshMe();
  }, [refreshMe, snap?.game?.epoch, snap?.phase]);
  useEffect(() => {
    const t = setInterval(refreshMe, 3000);
    return () => clearInterval(t);
  }, [refreshMe]);

  const connect = async () => {
    if (!info) return;
    try {
      if (info.mode === 'local') setWallet(devWallet());
      else {
        const rpc = info.rpcUrl;
        if (!rpc) throw new Error('server did not publish an RPC URL');
        setWallet(await starknetWallet(info, rpc));
      }
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const signIn = async () => {
    if (!info || !wallet || !roundId) return;
    try {
      await ensureSession(info, roundId, wallet);
      setSignedIn(true);
      toast('Signed in. Your moves are now signed by a key kept in this browser.', 'good');
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const join = async (id: string) => {
    if (!info) return;
    let w = wallet;
    if (!w) {
      await connect();
      return;
    }
    try {
      await w.join(id);
      toast('You joined the round. Sign in to play.', 'good');
      go(id);
      setRounds(await api.rounds());
      try {
        await ensureSession(info, id, w);
        setSignedIn(true);
      } catch (e) {
        toast(`Joined, but sign in failed: ${(e as Error).message}`, 'bad');
      }
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  if (error) return <div className="fatal"><h1>The Curse</h1><p>{error}</p><p className="muted">Start it with <code>npm run server</code> and reload.</p></div>;
  if (!info) return <div className="boot"><Logo size={84} /><p className="muted">Lighting the candles...</p></div>;

  return (
    <div className={`app ${snap?.game?.darkness ? 'darkness' : ''}`}>
      <header className="topbar">
        <a className="brand" href="#/" onClick={() => go(null)}>
          <Logo size={36} />
          <span className="brand-name">THE CURSE</span>
        </a>
        <nav className="top-actions">
          {info.mode === 'local' && <span className="chip warn" title="Randomness comes from a local secret. For testing only.">local test mode</span>}
          <button className="ghost-btn" onClick={() => setHowTo(true)}>How to play</button>
          {wallet ? (
            <span className="wallet-chip" title={wallet.address}>
              <span className="dot" />
              {wallet.kind === 'dev' ? 'Dev wallet' : wallet.label} {shortAddr(wallet.address)}
              {wallet.kind === 'dev' && (
                <button className="link" title="Create a fresh dev wallet" onClick={() => { resetDevWallet(); setWallet(devWallet()); toast('New dev wallet created'); }}>new</button>
              )}
            </span>
          ) : (
            <button className="btn" onClick={connect}>Connect wallet</button>
          )}
        </nav>
      </header>

      <main>
        {roundId && snap ? (
          <RoundView
            info={info}
            snap={snap}
            me={me}
            wallet={wallet}
            myIndex={myIndex}
            signedIn={signedIn}
            onSignIn={signIn}
            onJoin={() => join(roundId)}
            refreshMe={refreshMe}
            toast={toast}
          />
        ) : roundId ? (
          <div className="boot"><Logo size={84} /><p className="muted">Opening round {roundId}...</p></div>
        ) : (
          <Lobby info={info} rounds={rounds} wallet={wallet} onOpen={go} onJoin={join} onHowTo={() => setHowTo(true)} toast={toast} />
        )}
      </main>

      {howTo && <HowTo info={info} onClose={() => setHowTo(false)} />}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>{t.text}</div>
        ))}
      </div>
    </div>
  );
}
