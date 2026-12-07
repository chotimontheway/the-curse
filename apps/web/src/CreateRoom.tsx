import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { fmtStrk, fmtSeconds, parseStrk, weiToStrk, STRK, isHouseCreator } from './api.ts';
import type { Info, RoomBounds, RoundListItem } from './api.ts';
import type { CreateRoomParams, Wallet } from './wallet.ts';
import { Icon } from './Sigil.tsx';

const IN_PLAY = ['lobby', 'starting', 'open', 'resolving', 'finishing'];
const FEE_STEPS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];
const START_STEPS: [number, string][] = [
  [120, '2 min'],
  [300, '5 min'],
  [900, '15 min'],
  [1800, '30 min'],
  [3600, '1 hour'],
  [3 * 3600, '3 hours'],
  [6 * 3600, '6 hours'],
  [12 * 3600, '12 hours'],
  [24 * 3600, '1 day'],
  [48 * 3600, '2 days'],
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const sameAddr = (a: string, b: string) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

// The live room this wallet created, if any: the contract allows one per
// wallet (the owner and Fate are exempt).
export function myLiveRoom(info: Info, rounds: RoundListItem[], address: string | null | undefined): RoundListItem | undefined {
  if (!address || isHouseCreator(info, address)) return undefined;
  return rounds.find((r) => !!r.creator && sameAddr(r.creator, address) && r.phase !== 'ended' && r.phase !== 'cancelled');
}

// The bounds a creator may choose from. Falls back to the base config when the
// server does not publish room bounds.
export function roomBounds(info: Info, rooms: RoomBounds | null, rounds: RoundListItem[]) {
  const c = info.config;
  const baseFee = parseStrk(String(c.entryFee));
  const minFee = rooms ? BigInt(rooms.minEntryFee) : baseFee;
  const maxFee = rooms ? BigInt(rooms.maxEntryFee) : baseFee;
  const live = rooms ? rooms.liveRounds : rounds.filter((r) => IN_PLAY.includes(r.phase)).length;
  return {
    minFee,
    maxFee,
    floor: rooms?.minPlayersFloor ?? c.minPlayers,
    cap: rooms?.maxPlayersCap ?? c.maxPlayers,
    maxLive: rooms?.maxLiveRounds ?? Infinity,
    lead: rooms?.maxLobbyLead ?? 6 * 3600,
    live,
    full: rooms ? live >= rooms.maxLiveRounds : false,
  };
}

function Stepper({ value, min, max, onChange, label }: { value: number; min: number; max: number; onChange: (v: number) => void; label: string }) {
  return (
    <div className="cm-stepper">
      <button type="button" aria-label={`fewer ${label}`} disabled={value <= min} onClick={() => onChange(clamp(value - 1, min, max))}>−</button>
      <input
        className="cm-num"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ''}
        aria-label={label}
        onChange={(e) => onChange(Math.floor(Number(e.target.value)))}
        onBlur={() => onChange(clamp(Number.isFinite(value) ? value : min, min, max))}
      />
      <button type="button" aria-label={`more ${label}`} disabled={value >= max} onClick={() => onChange(clamp(value + 1, min, max))}>+</button>
    </div>
  );
}

export function CreateRoom(props: {
  info: Info;
  rooms: RoomBounds | null;
  rounds: RoundListItem[];
  wallet: Wallet | null;
  onCreate: (p: CreateRoomParams) => Promise<boolean>;
  onConnect: () => void;
  onOpen: (id: string) => void;
  onClose: () => void;
}) {
  const { info, wallet, onClose } = props;
  const cfg = info.config;
  const b = roomBounds(info, props.rooms, props.rounds);
  const [busy, setBusy] = useState(false);
  // The owner and Fate create rooms without a seat and outside the live room caps.
  const house = isHouseCreator(info, wallet?.address);
  const full = b.full && !house;
  const myLive = myLiveRoom(info, props.rounds, wallet?.address);

  const [fee, setFee] = useState(() => {
    const want = parseStrk(String(cfg.entryFee));
    return weiToStrk(want < b.minFee ? b.minFee : want > b.maxFee ? b.maxFee : want);
  });
  const [minP, setMinP] = useState(b.floor);
  const [maxP, setMaxP] = useState(() => clamp(Math.max(b.floor * 3, 20), b.floor, b.cap));
  const starts = START_STEPS.filter(([s]) => s <= b.lead - 120);
  const startOptions: [number, string][] = starts.length ? starts : [[60, '1 min']];
  const [start, setStart] = useState(() => (startOptions.find(([s]) => s === 300) ?? startOptions[0])[0]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [onClose, busy]);

  const feeWei = useMemo(() => {
    try {
      return parseStrk(fee);
    } catch {
      return null;
    }
  }, [fee]);

  const feeChips = FEE_STEPS.map((n) => BigInt(n) * STRK).filter((w) => w >= b.minFee && w <= b.maxFee);
  if (!feeChips.some((w) => w === b.minFee)) feeChips.unshift(b.minFee);
  if (!feeChips.some((w) => w === b.maxFee)) feeChips.push(b.maxFee);
  // At most seven chips, spread evenly, always with both ends.
  const chips = feeChips.length <= 7 ? feeChips : [...new Set([0, 1, 2, 3, 4, 5, 6].map((i) => Math.round((i * (feeChips.length - 1)) / 6)))].map((i) => feeChips[i]);

  const errors: string[] = [];
  if (feeWei === null || feeWei <= 0n) errors.push('Enter an entry fee in STRK.');
  else if (feeWei < b.minFee || feeWei > b.maxFee) errors.push(`The entry fee must be between ${weiToStrk(b.minFee)} and ${weiToStrk(b.maxFee)} STRK.`);
  if (!Number.isInteger(minP) || minP < b.floor || minP > b.cap) errors.push(`The minimum must be between ${b.floor} and ${b.cap} players.`);
  if (!Number.isInteger(maxP) || maxP < b.floor || maxP > b.cap) errors.push(`The maximum must be between ${b.floor} and ${b.cap} players.`);
  if (Number.isInteger(minP) && Number.isInteger(maxP) && minP > maxP) errors.push('The minimum cannot be above the maximum.');
  const ok = errors.length === 0 && !full && !myLive;

  const bps = (x: number) => (feeWei && feeWei > 0n ? (feeWei * BigInt(x)) / 10000n : 0n);
  const strk = (w: bigint) => fmtStrk(w, 3);
  const livePct = Number.isFinite(b.maxLive) ? Math.min(100, Math.round((b.live / Math.max(1, b.maxLive)) * 100)) : 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!wallet) {
      props.onConnect();
      return;
    }
    if (!ok || busy) return;
    setBusy(true);
    const done = await props.onCreate({ entryFee: weiToStrk(feeWei!), minPlayers: minP, maxPlayers: maxP, startInSeconds: start });
    setBusy(false);
    if (done) onClose();
  };

  return (
    <div className="modal-back" onClick={() => !busy && onClose()}>
      <div className="modal create-modal" role="dialog" aria-modal="true" aria-labelledby="cm-title" onClick={(e) => e.stopPropagation()}>
        <button className="modal-x" onClick={onClose} disabled={busy} aria-label="Close">×</button>
        <div className="cm-head">
          <span className="cm-sigil" aria-hidden><Icon name="flame" size={30} /></span>
          <p className="eyebrow">A new village</p>
          <h2 id="cm-title">Create a room</h2>
          <p className="cm-sub">Set the price of a seat and the size of the village. {house ? 'You create this room without a seat.' : 'You take the first seat.'}</p>
        </div>

        <form onSubmit={submit} className="cm-form">
          <fieldset className="cm-field" disabled={busy}>
            <legend>Entry fee</legend>
            <div className={`cm-fee ${feeWei !== null && feeWei > 0n && (feeWei < b.minFee || feeWei > b.maxFee) ? 'bad' : ''}`}>
              <Icon name="coin" size={20} />
              <input type="text" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value.replace(',', '.'))} aria-label="entry fee in STRK" />
              <span>STRK</span>
            </div>
            <div className="cm-chips">
              {chips.map((w) => (
                <button type="button" key={w.toString()} className={feeWei === w ? 'on' : ''} onClick={() => setFee(weiToStrk(w))}>{weiToStrk(w)}</button>
              ))}
            </div>
            <p className="cm-hint">From {weiToStrk(b.minFee)} to {weiToStrk(b.maxFee)} STRK. Every price in the room is a share of it.</p>
          </fieldset>

          <fieldset className="cm-field" disabled={busy}>
            <legend>Villagers</legend>
            <div className="cm-players">
              <div>
                <span className="cm-mini">At least</span>
                <Stepper value={minP} min={b.floor} max={Math.min(b.cap, Number.isInteger(maxP) ? maxP : b.cap)} onChange={setMinP} label="minimum players" />
              </div>
              <span className="cm-to">to</span>
              <div>
                <span className="cm-mini">At most</span>
                <Stepper value={maxP} min={Math.max(b.floor, Number.isInteger(minP) ? minP : b.floor)} max={b.cap} onChange={setMaxP} label="maximum players" />
              </div>
            </div>
            <p className="cm-hint">From {b.floor} to {b.cap}. The curses are drawn once the minimum has joined and the start time has passed.</p>
          </fieldset>

          <fieldset className="cm-field" disabled={busy}>
            <legend>Earliest start</legend>
            <div className="cm-seg" role="radiogroup" aria-label="earliest start">
              {startOptions.map(([s, label]) => (
                <button type="button" key={s} role="radio" aria-checked={start === s} className={start === s ? 'on' : ''} onClick={() => setStart(s)}>{label}</button>
              ))}
            </div>
            <p className="cm-hint">
              The room keeps gathering until then, and after it until the minimum is reached.
              {info.mode === 'starknet' && ` If it is still short ${fmtSeconds(info.timing.cancelGrace)} after the start time, anyone can cancel it and every fee comes back. While you are alone in it, you can cancel it yourself.`}
            </p>
          </fieldset>

          <div className="cm-summary">
            <div className="cm-join">
              <Icon name="check" size={18} />
              {house ? (
                <span>You create this room without a seat. No fee is paid.</span>
              ) : (
                <span>You join automatically. Fee <b>{feeWei && feeWei > 0n ? strk(feeWei) : '?'} STRK</b></span>
              )}
            </div>
            <dl>
              <div><dt>Pot when full</dt><dd>{feeWei && Number.isInteger(maxP) ? `${fmtStrk(feeWei * BigInt(Math.max(0, maxP)), 2)} STRK` : '?'}</dd></div>
              <div><dt>Extra pass</dt><dd>from {strk(bps(cfg.passBps))} STRK, +{strk(bps(cfg.passStepBps))} each</dd></div>
              <div><dt>Lantern</dt><dd>{strk(bps(cfg.lanternBps))} STRK each, up to {cfg.maxLanterns}</dd></div>
              <div><dt>Charm</dt><dd>{strk(bps(cfg.charmBps))} STRK, then {strk(bps(cfg.charmBps) * 2n)}</dd></div>
              <div><dt>Mirror</dt><dd>{strk(bps(cfg.mirrorBps))} STRK, then {strk(bps(cfg.mirrorBps) * 2n)}</dd></div>
            </dl>
          </div>

          <div className={`cm-live ${full || myLive ? 'full' : ''}`}>
            <div className="cm-live-top">
              <span><Icon name="hourglass" size={15} /> Rooms in play</span>
              <b>{b.live}{Number.isFinite(b.maxLive) ? ` of ${b.maxLive}` : ''}</b>
            </div>
            {Number.isFinite(b.maxLive) && <div className="cm-live-bar"><div style={{ width: `${livePct}%` }} /></div>}
            {full && <p className="small">Every room slot is in play. A slot frees up when a round ends; join a gathering room meanwhile.</p>}
            {b.full && house && <p className="small muted">Every player slot is in play, but this wallet is the owner or Fate and may still create a room.</p>}
            {myLive ? (
              <p className="small">
                You already have a live room: round {myLive.id}. Each wallet may run one room at a time, so you can create another once it ends or is cancelled.
                <button type="button" className="link" onClick={() => { onClose(); props.onOpen(myLive.id); }}>Open round {myLive.id}</button>
              </p>
            ) : (
              !house && <p className="small muted">One live room per wallet: you can create another once this one ends or is cancelled.</p>
            )}
          </div>

          {errors.length > 0 && (
            <ul className="cm-errors">
              {errors.map((x) => <li key={x}>{x}</li>)}
            </ul>
          )}

          <div className="cm-actions">
            <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>Cancel</button>
            {wallet ? (
              <button type="submit" className={`btn big ${ok && !busy ? 'glow' : ''}`} disabled={!ok || busy}>
                <Icon name="flame" /> {busy ? (wallet.kind === 'dev' ? 'Opening...' : 'Waiting for the wallet...') : house ? 'Create room' : `Create and join · ${feeWei && feeWei > 0n ? strk(feeWei) : '?'} STRK`}
              </button>
            ) : (
              <button type="submit" className="btn big">Connect wallet</button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
