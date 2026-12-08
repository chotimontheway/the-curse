import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { api, fmtStrk, fmtSeconds, fmtLocalTime, fmtUtcTime, parseStrk, weiToStrk, friendlyCreateError, waitForRound } from './api.ts';
import type { Health, Info, RoomBounds, RoundListItem } from './api.ts';
import type { OwnerRoomParams, Wallet } from './wallet.ts';
import { roomBounds } from './CreateRoom.tsx';
import { Icon } from './Sigil.tsx';
import type { Toast } from './App.tsx';

// The owner page (#/admin): the contract owner opens rooms at set times, up to
// max_lobby_lead ahead, and cancels a room that has not started. Each new room
// also claims what the server left for the owner (treasury shares, forfeits).
// The contract enforces all of it: any other wallet is refused on-chain.

// The transaction must land before the start time, and before the lead runs out.
const MIN_AHEAD = 5 * 60;
const LEAD_MARGIN = 10 * 60;

const sameAddr = (a: string | null | undefined, b: string | null | undefined) => {
  try {
    return !!a && !!b && BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

const pad = (n: number) => String(n).padStart(2, '0');
// Unix seconds to the value of a datetime-local input, in this browser's time zone.
function toLocalInput(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}
function zoneLabel(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${zone ?? 'local time'}, UTC${sign}${Math.floor(a / 60)}${a % 60 ? `:${pad(a % 60)}` : ''}`;
}
const listIds = (ids: string[]) => (ids.length <= 1 ? ids.join('') : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`);

export function Admin(props: {
  info: Info;
  rooms: RoomBounds | null;
  rounds: RoundListItem[];
  wallet: Wallet | null;
  onConnect: () => void;
  onOpen: (id: string) => void;
  onRoundsChanged: () => void;
  toast: (text: string, tone?: Toast['tone']) => void;
}) {
  const { info, wallet, toast } = props;
  const b = roomBounds(info, props.rooms, props.rounds);
  const isOwner = !!wallet && sameAddr(wallet.address, info.owner);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [start, setStart] = useState(() => toLocalInput(Math.ceil((Date.now() / 1000 + 3600) / 3600) * 3600));
  const [fee, setFee] = useState(() => weiToStrk(b.minFee));
  const [minP, setMinP] = useState(b.floor);
  const [maxP, setMaxP] = useState(b.cap);
  const [busy, setBusy] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (info.mode !== 'starknet') return;
    const load = () => api.health().then(setHealth).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [info.mode]);

  const startTime = fromLocalInput(start);
  const feeWei = useMemo(() => {
    try {
      return parseStrk(fee);
    } catch {
      return null;
    }
  }, [fee]);
  const latest = now + b.lead - LEAD_MARGIN;
  const errors: string[] = [];
  if (startTime === null) errors.push('Pick a start date and time.');
  else if (startTime < now + MIN_AHEAD) errors.push(`The start must be at least ${MIN_AHEAD / 60} minutes from now.`);
  else if (startTime > latest) errors.push(`The start can be at most ${fmtSeconds(b.lead - LEAD_MARGIN)} from now (until ${fmtLocalTime(latest)}).`);
  if (feeWei === null || feeWei <= 0n) errors.push('Enter an entry fee in STRK.');
  else if (feeWei < b.minFee || feeWei > b.maxFee) errors.push(`The entry fee must be between ${weiToStrk(b.minFee)} and ${weiToStrk(b.maxFee)} STRK.`);
  if (!Number.isInteger(minP) || minP < b.floor || minP > b.cap) errors.push(`The minimum must be between ${b.floor} and ${b.cap} players.`);
  if (!Number.isInteger(maxP) || maxP < b.floor || maxP > b.cap) errors.push(`The maximum must be between ${b.floor} and ${b.cap} players.`);
  if (Number.isInteger(minP) && Number.isInteger(maxP) && minP > maxP) errors.push('The minimum cannot be above the maximum.');
  const ok = errors.length === 0 && isOwner && !busy;

  const upcoming = props.rounds.filter((r) => r.phase === 'lobby').sort((x, y) => x.startTime - y.startTime);
  const sameStart = startTime !== null ? upcoming.filter((r) => Math.abs(r.startTime - startTime) < 60) : [];
  const claims = info.treasuryPending ?? [];
  const forfeits = !!info.forfeitsPending;

  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (!wallet?.openRoomAt || !ok || startTime === null || feeWei === null) return;
    setBusy('open');
    try {
      // The newest list of claims, read right before signing.
      const fresh = await api.info().catch(() => info);
      const p: OwnerRoomParams = { startTime, entryFee: weiToStrk(feeWei), minPlayers: minP, maxPlayers: maxP, claimRounds: fresh.treasuryPending ?? [], claimForfeits: !!fresh.forfeitsPending };
      toast('Confirm the new room in your wallet', 'info');
      let id: string;
      try {
        id = await wallet.openRoomAt(p);
      } catch (err) {
        // A claim made in the meantime (by the server) fails the whole transaction:
        // when the list has changed since, try once more with the new one.
        if (!p.claimRounds.length && !p.claimForfeits) throw err;
        const again = await api.info();
        const nextClaims = again.treasuryPending ?? [];
        if (nextClaims.join(',') === p.claimRounds.join(',') && !!again.forfeitsPending === p.claimForfeits) throw err;
        toast('A claim in this transaction was made in the meantime. Confirm the room again without it.', 'info');
        id = await wallet.openRoomAt({ ...p, claimRounds: nextClaims, claimForfeits: !!again.forfeitsPending });
      }
      props.onRoundsChanged();
      const seen = await waitForRound(id, 30_000);
      toast(`Room ${id} is open: ${fmtLocalTime(startTime)} your time (${fmtUtcTime(startTime)}).${seen ? '' : ' The game server will show it in a moment.'}`, 'good');
      props.onRoundsChanged();
    } catch (err) {
      toast(friendlyCreateError((err as Error).message), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const cancel = async (r: RoundListItem) => {
    if (!wallet?.cancelRound || busy) return;
    const who = r.players ? ` ${r.players} player${r.players === 1 ? ' has' : 's have'} joined; each can take the entry fee back with Claim refund.` : ' Nobody has joined yet.';
    if (!window.confirm(`Cancel round ${r.id} (${fmtLocalTime(r.startTime)} your time)?${who} This cannot be undone.`)) return;
    setBusy(`cancel-${r.id}`);
    try {
      toast('Confirm the cancel in your wallet', 'info');
      await wallet.cancelRound(r.id);
      toast(`Round ${r.id} is cancelled.`, 'good');
      props.onRoundsChanged();
    } catch (err) {
      toast((err as Error).message, 'bad');
    } finally {
      setBusy(null);
    }
  };

  if (info.mode !== 'starknet' || !info.owner) {
    return (
      <div className="admin">
        <h1>Owner page</h1>
        <p className="muted">This page works only when the game runs on Starknet.</p>
      </div>
    );
  }

  return (
    <div className="admin">
      <header className="admin-head">
        <p className="eyebrow">Owner page</p>
        <h1>Schedule rooms</h1>
        <p className="muted">
          Only the contract owner opens rooms. Each one is open on-chain from now until it starts, so players can join ahead.
          Times below are in your time zone ({zoneLabel()}), with the UTC time the contract uses next to them.
        </p>
      </header>

      {!wallet ? (
        <div className="admin-card">
          <p>Connect the owner wallet to open or cancel rooms.</p>
          <button className="btn" onClick={props.onConnect}>Connect wallet</button>
        </div>
      ) : !isOwner ? (
        <div className="admin-card warn">
          <p>The connected wallet is not the contract owner, so the contract refuses its rooms.</p>
          <p className="small">Connected: <span className="mono">{wallet.address}</span></p>
          <p className="small">Owner: <span className="mono">{info.owner}</span></p>
        </div>
      ) : null}

      <div className="admin-grid">
        <form className="admin-card admin-form" onSubmit={open}>
          <h2><Icon name="flame" size={18} /> Open a room</h2>
          <fieldset disabled={!!busy || !isOwner}>
            <label>
              <span>Starts at (your time)</span>
              <input type="datetime-local" value={start} min={toLocalInput(now + MIN_AHEAD)} max={toLocalInput(latest)} onChange={(e) => setStart(e.target.value)} />
            </label>
            {startTime !== null && <p className="small muted">{fmtUtcTime(startTime)} · {startTime > now ? `in ${fmtSeconds(startTime - now)}` : 'in the past'}</p>}
            <label>
              <span>Entry fee (STRK)</span>
              <input type="text" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value.replace(',', '.'))} />
            </label>
            <p className="small muted">From {weiToStrk(b.minFee)} to {weiToStrk(b.maxFee)} STRK.</p>
            <div className="admin-pair">
              <label>
                <span>Min players</span>
                <input type="number" min={b.floor} max={b.cap} value={Number.isFinite(minP) ? minP : ''} onChange={(e) => setMinP(Math.floor(Number(e.target.value)))} />
              </label>
              <label>
                <span>Max players</span>
                <input type="number" min={b.floor} max={b.cap} value={Number.isFinite(maxP) ? maxP : ''} onChange={(e) => setMaxP(Math.floor(Number(e.target.value)))} />
              </label>
            </div>
            <p className="small muted">From {b.floor} to {b.cap}. Rooms can be opened up to {fmtSeconds(b.lead)} ahead.</p>
          </fieldset>

          {sameStart.length > 0 && <p className="small warn-text">Round {listIds(sameStart.map((r) => r.id))} already starts at this time.</p>}
          {(claims.length > 0 || forfeits) && (
            <p className="small">
              <Icon name="coin" size={14} /> This transaction also claims {claims.length > 0 && <>the treasury share of round {listIds(claims)}</>}
              {claims.length > 0 && forfeits && ' and '}
              {forfeits && 'the Antidote forfeits'}, paid to the treasury.
            </p>
          )}
          {errors.length > 0 && isOwner && (
            <ul className="cm-errors">
              {errors.map((x) => <li key={x}>{x}</li>)}
            </ul>
          )}
          <button type="submit" className={`btn big ${ok ? 'glow' : ''}`} disabled={!ok}>
            {busy === 'open' ? 'Waiting for the wallet...' : startTime !== null && feeWei ? `Open room · ${fmtLocalTime(startTime)}` : 'Open room'}
          </button>
        </form>

        <div className="admin-card">
          <h2><Icon name="hourglass" size={18} /> Rooms not started</h2>
          {upcoming.length === 0 ? (
            <p className="muted">No room is waiting to start.</p>
          ) : (
            <table className="admin-table">
              <thead>
                <tr><th>Round</th><th>Starts</th><th>Fee</th><th>Players</th><th /></tr>
              </thead>
              <tbody>
                {upcoming.map((r) => (
                  <tr key={r.id}>
                    <td><button className="link" onClick={() => props.onOpen(r.id)}>{r.id}</button></td>
                    <td>
                      {fmtLocalTime(r.startTime)}
                      <span className="small muted block">{fmtUtcTime(r.startTime)} · {r.startTime > now ? `in ${fmtSeconds(r.startTime - now)}` : 'start time passed'}</span>
                    </td>
                    <td>{fmtStrk(r.entryFee, 3)} STRK</td>
                    <td>{r.players} / {r.minPlayers} to {r.maxPlayers}</td>
                    <td>
                      <button className="ghost-btn small" disabled={!isOwner || !!busy} onClick={() => cancel(r)}>{busy === `cancel-${r.id}` ? 'Cancelling...' : 'Cancel'}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2 className="admin-sub"><Icon name="coin" size={18} /> Treasury and Fate</h2>
          <p className="small">
            {claims.length === 0 && !forfeits
              ? 'Nothing is waiting: the server claims each round’s treasury share once its challenge window is over.'
              : `Waiting for your next room: ${claims.length ? `round ${listIds(claims)}` : ''}${claims.length && forfeits ? ' and ' : ''}${forfeits ? 'Antidote forfeits' : ''}.`}
          </p>
          {health && (
            <p className={`small ${health.fateWarn || health.fateLow ? 'warn-text' : 'muted'}`}>
              Fate gas balance: {health.fateStrk === null ? 'unknown' : `${Number(health.fateStrk).toLocaleString('en-US', { maximumFractionDigits: 2 })} STRK`}.
              {health.fateLow ? ' Below the minimum: top it up now.' : health.fateWarn ? ' Getting low: top it up soon.' : ''}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
