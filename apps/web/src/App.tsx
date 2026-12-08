import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, streamRound, waitForRound, isHouseCreator, friendlyCreateError, explorerUrl } from './api.ts';
import type { Info, PrivateSnapshot, PublicSnapshot, RoomBounds, RoundListItem } from './api.ts';
import { devWallet, ensureSession, hasSession, clearSession, readAuth, starknetWallet, resetDevWallet } from './wallet.ts';
import type { CreateRoomParams, Wallet } from './wallet.ts';
import { Logo } from './Sigil.tsx';
import { Lobby } from './Lobby.tsx';
import { RoundView } from './RoundView.tsx';
import { HowTo } from './HowTo.tsx';
import { Admin } from './Admin.tsx';
import { shortAddr, setHouse } from './names.ts';

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'bad' | 'good';
  sticky?: boolean;
}

const TOAST_URL = /(https?:\/\/[^\s)]+)/;

// #/admin: the owner page.
function useAdminRoute(): boolean {
  const [on, setOn] = useState(() => location.hash.startsWith('#/admin'));
  useEffect(() => {
    const f = () => setOn(location.hash.startsWith('#/admin'));
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return on;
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

const isOwnerWallet = (owner: string, address: string) => {
  try {
    return BigInt(owner) === BigInt(address);
  } catch {
    return false;
  }
};

export function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [rounds, setRounds] = useState<RoundListItem[]>([]);
  const [rooms, setRooms] = useState<RoomBounds | null>(null);
  // Fields that change while the page is open, polled with the room list.
  const [extras, setExtras] = useState<Pick<Info, 'playerRooms' | 'treasuryPending' | 'forfeitsPending'>>({});
  const [roundId, go] = useHashRoute();
  const adminPage = useAdminRoute();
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
    // A message with a link (a transaction still pending) stays until the player closes it.
    const sticky = TOAST_URL.test(text);
    setToasts((t) => [...t.filter((x) => x.sticky), ...t.filter((x) => !x.sticky).slice(-3), { id, text, tone, sticky }]);
    if (!sticky) setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'bad' ? Math.max(5200, text.length * 60) : 5200);
  }, []);

  useEffect(() => {
    api.info().then((i) => {
      setHouse(i.houseAddresses ?? []);
      setInfo(i);
      setRooms(i.rooms ?? null);
      if (i.mode === 'local') setWallet(devWallet());
    }).catch(() => setError('The game server cannot be reached right now.'));
  }, []);

  useEffect(() => {
    if (!info) return;
    // The live-room count changes as rooms are created and finish: keep it fresh with the list.
    const load = () => {
      api.rounds().then(setRounds).catch(() => {});
      api.info().then((i) => {
        if (i.rooms) setRooms(i.rooms);
        setExtras({ ...(i.playerRooms !== undefined && { playerRooms: i.playerRooms }), treasuryPending: i.treasuryPending, forfeitsPending: i.forfeitsPending });
      }).catch(() => {});
    };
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

  const view = useMemo(() => (info ? { ...info, ...extras } : null), [info, extras]);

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
      // Each room has its own fee: take it from the list, the open round, or the server.
      const fee = rounds.find((r) => r.id === id)?.entryFee ?? (snap?.roundId === id ? snap.chain?.entryFee : undefined) ?? (await api.round(id)).chain?.entryFee;
      if (!fee) throw new Error('could not read the entry fee of this room');
      await w.join(id, fee);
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

  // Create a room. The creator joins it automatically, so the same sign-in
  // follows. The contract owner and Fate create it without a seat: no sign-in.
  const create = async (p: CreateRoomParams): Promise<boolean> => {
    if (!info || !wallet) return false;
    const houseWallet = isHouseCreator(info, wallet.address);
    try {
      toast(wallet.kind === 'dev' ? 'Opening the room...' : houseWallet ? 'Confirm the new room in your wallet' : 'Confirm the fee and the new room in your wallet', 'info');
      const id = await wallet.createRoom(p);
      // The server may pick up a room created on-chain a few seconds later.
      if (!(await waitForRound(id, 30_000))) {
        toast(`Room ${id} was created, but the game server does not show it yet. Find it in the lobby in a moment.`, 'bad');
        api.rounds().then(setRounds).catch(() => {});
        return true;
      }
      toast(houseWallet ? `Room ${id} is open. This wallet has no seat in it.` : `Room ${id} is open and you have a seat. Sign in to play.`, 'good');
      go(id);
      api.rounds().then(setRounds).catch(() => {});
      api.info().then((i) => i.rooms && setRooms(i.rooms)).catch(() => {});
      if (!houseWallet) {
        try {
          await ensureSession(info, id, wallet);
          setSignedIn(true);
        } catch (e) {
          toast(`Room created, but sign in failed: ${(e as Error).message}`, 'bad');
        }
      }
      return true;
    } catch (e) {
      toast(friendlyCreateError((e as Error).message), 'bad');
      return false;
    }
  };

  if (error) return <div className="fatal"><h1>The Curse</h1><p>{error}</p><p className="muted">Please reload the page in a moment.</p></div>;
  if (!info || !view) return <div className="boot"><Logo size={84} /><p className="muted">Lighting the candles...</p></div>;

  return (
    <div className={`app ${snap?.game?.darkness ? 'darkness' : ''}`}>
      <header className="topbar">
        <a className="brand" href="#/" onClick={() => go(null)}>
          <Logo size={36} />
          <span className="brand-name">THE CURSE</span>
        </a>
        <nav className="top-actions">
          {info.mode === 'local' && <span className="chip warn" title="Randomness comes from a local secret. For testing only.">local test mode</span>}
          {info.owner && wallet && isOwnerWallet(info.owner, wallet.address) && <a className="ghost-btn" href="#/admin">Owner</a>}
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
        {adminPage ? (
          <Admin
            info={view}
            rooms={rooms}
            rounds={rounds}
            wallet={wallet}
            onConnect={connect}
            onOpen={go}
            onRoundsChanged={() => {
              api.rounds().then(setRounds).catch(() => {});
              api.info().then((i) => {
                if (i.rooms) setRooms(i.rooms);
                setExtras((x) => ({ ...x, treasuryPending: i.treasuryPending, forfeitsPending: i.forfeitsPending }));
              }).catch(() => {});
            }}
            toast={toast}
          />
        ) : roundId && snap ? (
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
          <Lobby info={view} rooms={rooms} rounds={rounds} wallet={wallet} onOpen={go} onJoin={join} onCreate={create} onConnect={connect} onHowTo={() => setHowTo(true)} toast={toast} />
        )}
      </main>

      {info.mode === 'starknet' && info.gameAddress && (
        <footer className="site-foot small muted">
          Game contract <a className="mono" href={explorerUrl(info, 'contract', info.gameAddress)} target="_blank" rel="noreferrer">{info.gameAddress}</a>
        </footer>
      )}

      {howTo && <HowTo info={view} onClose={() => setHowTo(false)} />}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.text.split(TOAST_URL).map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer">{part}</a> : part))}
            {t.sticky && <button className="link toast-x" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>Close</button>}
          </div>
        ))}
      </div>
    </div>
  );
}
