import { useEffect, useMemo, useState } from 'react';
import type { Action, ActiveEvent, PrivateNote, ItemKind, GameConfig } from '@curse/engine';
import { verifyBundle } from '@curse/engine';
import type { RevealBundle } from '@curse/engine';
import { api, fmtStrk, fmtSeconds, passQuote } from './api.ts';
import type { Info, PrivateSnapshot, PublicSnapshot } from './api.ts';
import { signAction } from './wallet.ts';
import type { BuyKind, Wallet } from './wallet.ts';
import { villageName, curseOdds, shortAddr } from './names.ts';
import { fmtDuration } from './Lobby.tsx';
import { Icon, Ring, Sigil } from './Sigil.tsx';

type ToastFn = (t: string, tone?: 'info' | 'bad' | 'good') => void;

function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// Will the list for the next epoch be hidden? Then a haunt cannot work.
function nextListHidden(g: NonNullable<PublicSnapshot['game']>): boolean {
  const next = g.epoch + 1;
  const fogNext = (g.event?.kind === 'fog' && g.event.endEpoch >= next) || (g.upcomingEvent?.kind === 'fog' && g.upcomingEvent.startEpoch === next);
  return g.darkness || fogNext;
}

// Runs a wallet call with a toast and a refresh, and turns errors into a toast.
async function walletCall(toast: ToastFn, refresh: () => Promise<void>, wait: string, done: string, fn: () => Promise<void>) {
  try {
    toast(wait, 'info');
    await fn();
    toast(done, 'good');
    setTimeout(refresh, 2500);
  } catch (e) {
    toast((e as Error).message, 'bad');
  }
}

const EVENT_TEXT: Record<ActiveEvent['kind'], { name: string; text: string }> = {
  bloodMoon: { name: 'Blood Moon', text: 'Fuses burn twice as fast.' },
  fog: { name: 'Fog', text: 'The At Risk list is hidden.' },
  whirlwind: { name: 'Whirlwind', text: 'Every curse jumps to a random villager.' },
  nightMarket: { name: 'Night Market', text: 'Passes and items cost half.' },
  freePassage: { name: 'Free Passage', text: 'Passing does not use up your passes.' },
};

const ITEM_KINDS: ItemKind[] = ['charm', 'mirror', 'antidote'];

// Item texts follow the config, so they stay true if the epochs change.
function itemText(c: GameConfig): Record<ItemKind, { name: string; text: string; glyph: string }> {
  const ep = (n: number) => `${n} epoch${n === 1 ? '' : 's'}`;
  return {
    charm: { name: 'Charm', text: `A ward for ${ep(c.charmEpochs)}: no new curse, split, Whirlwind or Antidote can land on you. A pass still can. If every clean villager is warded, the round's last curse or a curse sent off by the Antidote may still land on you.`, glyph: '✦' },
    mirror: { name: 'Mirror', text: `The next curse passed to you within ${ep(c.mirrorEpochs)} bounces back to the sender, and you learn who sent it.`, glyph: '◈' },
    antidote: { name: 'Antidote', text: 'If you hold a curse, it leaves you for a random villager. You learn whether you held one, and nothing can land on you for the rest of that epoch and the next one, passes included.', glyph: '⚗' },
  };
}

export function RoundView(props: {
  info: Info;
  snap: PublicSnapshot;
  me: PrivateSnapshot | null;
  wallet: Wallet | null;
  myIndex: number;
  signedIn: boolean;
  onSignIn: () => void;
  onJoin: () => void;
  refreshMe: () => Promise<void>;
  toast: ToastFn;
}) {
  const { info, snap, me, wallet, myIndex, signedIn, toast } = props;
  const g = snap.game;
  const [target, setTarget] = useState<number | null>(null);
  const [filter, setFilter] = useState<'all' | 'risk' | 'streak' | 'ghosts'>('all');
  const name = (i: number) => (g ? villageName(g.players[i].addr, i) : `#${i + 1}`);

  if (snap.phase === 'cancelled' || snap.chain?.status === 'cancelled') return <Cancelled {...props} />;
  if (!g) return <Gathering {...props} />;
  if (snap.phase === 'ended' || snap.phase === 'finishing' || g.ended) return <Results {...props} name={name} />;

  const send = async (action: Action, ok: string) => {
    if (!wallet) return;
    if (snap.phase !== 'open') {
      toast('Fate is resolving the epoch. Try again in a moment.', 'bad');
      return;
    }
    try {
      const out = await api.action(snap.roundId, signAction(snap.roundId, wallet.address, g.epoch, action));
      if (out.lantern) toast(`Your lantern shows ${name(out.lantern.target)} is ${out.lantern.holds ? 'CURSED' : 'clean'}.`, out.lantern.holds ? 'bad' : 'good');
      else toast(ok, 'good');
      await props.refreshMe();
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const buy = async (kind: BuyKind) => {
    if (!wallet) return;
    try {
      toast(wallet.kind === 'dev' ? 'Buying...' : 'Confirm the purchase in your wallet', 'info');
      await wallet.buy(snap.roundId, kind, 1);
      toast('Purchased. You can use it as soon as it shows up, this epoch included.', 'good');
      setTimeout(props.refreshMe, 2500);
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  return (
    <div className="round">
      <RoundHeader snap={snap} info={info} wallet={wallet} toast={toast} refresh={props.refreshMe} />
      <div className="round-body">
        <section className="village-col">
          <div className="village-head">
            <h2>The village</h2>
            <div className="filters" role="tablist">
              {(['all', 'risk', 'streak', 'ghosts'] as const).map((f) => (
                <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                  {f === 'all' ? 'All' : f === 'risk' ? `At Risk ${g.riskList ? `(${g.riskList.length})` : ''}` : f === 'streak' ? 'Long streaks' : 'Ghosts'}
                </button>
              ))}
            </div>
          </div>
          <Village snap={snap} myIndex={myIndex} cards={me?.view?.cards ?? []} target={target} onTarget={setTarget} filter={filter} name={name} />
          <History snap={snap} name={name} myIndex={myIndex} onTarget={setTarget} />
        </section>
        <aside className="side-col">
          {myIndex < 0 ? (
            <div className="panel">
              <h3>Spectating</h3>
              <p className="muted">You are not in this round. Watch the list, or join a gathering round from the lobby.</p>
            </div>
          ) : !signedIn ? (
            <div className="panel">
              <h3>Sign in to play</h3>
              <p className="muted">One signature authorizes a key that stays in this browser. After that, your moves need no wallet popups.</p>
              <button className="btn wide" onClick={props.onSignIn}>Sign in</button>
            </div>
          ) : !me?.view ? (
            <div className="panel"><p className="muted">Loading your hand...</p></div>
          ) : me.view.alive ? (
            <AlivePanel info={info} snap={snap} me={me} myIndex={myIndex} target={target} setTarget={setTarget} name={name} send={send} buy={buy} wallet={wallet!} toast={toast} refreshMe={props.refreshMe} />
          ) : (
            <GhostPanel snap={snap} me={me} myIndex={myIndex} target={target} name={name} send={send} />
          )}
          {me && wallet && !me.view?.alive && <AntidoteMoney info={info} snap={snap} me={me} wallet={wallet} toast={toast} refresh={props.refreshMe} />}
          {me && <NotesPanel me={me} name={name} />}
        </aside>
      </div>
    </div>
  );
}

// ---------- header with countdown ----------

function RoundHeader({ snap, info, wallet, toast, refresh }: { snap: PublicSnapshot; info: Info; wallet: Wallet | null; toast: ToastFn; refresh: () => Promise<void> }) {
  const g = snap.game!;
  const now = useNow(250);
  const left = snap.epochEndsAt - now;
  const pct = Math.max(0, Math.min(100, (left / snap.epochMs) * 100));
  const resolving = snap.phase === 'resolving' || left <= 0;
  const darkCurses = Math.min(info.config.darknessCurses, Math.max(1, g.survivors - 1));
  return (
    <div className={`round-head ${resolving ? 'resolving' : ''}`}>
      <Ring pct={resolving ? 1 : pct / 100} tone={pct < 25 || resolving ? 'red' : 'gold'}>
        <span className="ring-label">Epoch</span>
        <span className="ring-epoch">{g.epoch}</span>
      </Ring>
      <div className="rh-main">
        <div className="rh-title">
          <span className="round-no">Round {snap.roundId}</span>
          {snap.chain?.entryFee && <span className="chip" title="This room's entry fee and size">{fmtStrk(snap.chain.entryFee, 3)} STRK seat · {snap.chain.minPlayers} to {snap.chain.maxPlayers} players</span>}
          {g.darkness && <span className="chip red">Darkness</span>}
        </div>
        <div className="timer-text" aria-live="polite">{resolving ? 'Fate is drawing the next list...' : <><b>{fmtDuration(left)}</b> left to act this epoch</>}</div>
      </div>
      <div className="rh-stats">
        <Stat icon="people" label="Alive" value={`${g.survivors}`} sub={`of ${g.startPlayers}`} />
        <Stat icon="flame" label="Curses" value={String(g.cursesActive)} tone="red" />
        <Stat icon="eye" label="At Risk" value={g.riskList ? String(g.riskList.length) : '?'} />
        <Stat icon="coin" label="Pot STRK" value={fmtStrk(snap.chain?.pool, 0)} tone="gold" />
      </div>
      {(g.event || g.upcomingEvent || g.darkness) && (
        <div className="event-row">
          {g.darkness && <span className="event dark"><Icon name="moon" size={16} /> <b>Darkness.</b> The list is gone, fuses burn faster and at least {darkCurses} curse{darkCurses === 1 ? '' : 's'} stay in play.</span>}
          {g.event && <span className={`event active ev-${g.event.kind}`}><Icon name="flame" size={16} /> <b>{EVENT_TEXT[g.event.kind].name}.</b> {EVENT_TEXT[g.event.kind].text} Until epoch {g.event.endEpoch}.</span>}
          {g.upcomingEvent && <span className="event soon"><Icon name="hourglass" size={16} /> Next epoch: <b>{EVENT_TEXT[g.upcomingEvent.kind].name}.</b> {EVENT_TEXT[g.upcomingEvent.kind].text}</span>}
        </div>
      )}
      <StallNotice snap={snap} info={info} wallet={wallet} toast={toast} refresh={refresh} />
    </div>
  );
}

// If Fate stops making progress, anyone may cancel the round and everyone takes a full refund.
function StallNotice({ snap, info, wallet, toast, refresh }: { snap: PublicSnapshot; info: Info; wallet: Wallet | null; toast: ToastFn; refresh: () => Promise<void> }) {
  const now = useNow(5000) / 1000;
  const c = snap.chain;
  if (!c || info.mode !== 'starknet') return null;
  const stalled = (c.status === 'starting' || c.status === 'playing') && !c.gameOver && now >= c.lastProgress + info.timing.stallTimeout;
  const lobbyClosed = c.status === 'open' && now >= c.startTime + info.timing.cancelGrace;
  if (!stalled && !lobbyClosed) return null;
  return (
    <div className="event-row">
      <span className="event dark">
        <Icon name="skull" size={16} /> {stalled ? <><b>Fate has gone quiet</b> for {fmtSeconds(now - c.lastProgress)}.</> : <><b>The lobby closed</b> without starting.</>} Anyone can cancel the round; then every player takes back everything they paid.
        {wallet?.cancelRound && <button className="ghost-btn small" onClick={() => walletCall(toast, refresh, 'Confirm in your wallet', 'Round cancelled. Claim your refund.', () => wallet.cancelRound!(snap.roundId))}>Cancel round</button>}
      </span>
    </div>
  );
}

function Stat({ icon, label, value, sub, tone }: { icon: string; label: string; value: string; sub?: string; tone?: 'red' | 'gold' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <Icon name={icon} size={18} className="stat-i" />
      <span className="stat-v">{value}{sub && <small> {sub}</small>}</span>
      <span className="stat-l">{label}</span>
    </div>
  );
}

// ---------- village grid ----------

function Village(props: {
  snap: PublicSnapshot;
  myIndex: number;
  cards: number[];
  target: number | null;
  onTarget: (i: number | null) => void;
  filter: 'all' | 'risk' | 'streak' | 'ghosts';
  name: (i: number) => string;
}) {
  const g = props.snap.game!;
  const listed = new Set(g.riskList ?? []);
  const recent = g.riskHistory.slice(-8);
  let players = g.players;
  if (props.filter === 'risk') players = players.filter((p) => listed.has(p.index));
  if (props.filter === 'streak') players = players.filter((p) => p.alive && p.riskStreak >= 2).sort((a, b) => b.riskStreak - a.riskStreak);
  if (props.filter === 'ghosts') players = players.filter((p) => !p.alive);
  if (players.length === 0) return <p className="muted empty">Nobody here.</p>;
  return (
    <div className="village" role="grid">
      {players.map((p) => {
        const isMe = p.index === props.myIndex;
        const pips = recent.map((l) => (l === null ? 'x' : l.includes(p.index) ? '1' : '0'));
        const cls = ['tile', p.alive ? '' : 'ghost', listed.has(p.index) ? 'risk' : '', listed.has(p.index) && p.riskStreak >= 3 ? 'hot' : '', isMe ? 'me' : '', props.cards.includes(p.index) ? 'card' : '', props.target === p.index ? 'targeted' : ''].join(' ');
        return (
          <button key={p.index} className={cls} onClick={() => props.onTarget(props.target === p.index ? null : p.index)} title={`${props.name(p.index)}\n${p.addr}${p.alive ? '' : `\nTaken in epoch ${p.eliminatedEpoch}`}`}>
            <span className="tile-top">
              <Sigil addr={p.addr} size={34} className="tile-sigil" />
              <span className="tile-name">{props.name(p.index)}</span>
            </span>
            <span className="tile-meta">
              {isMe && <span className="tag me">you</span>}
              {props.cards.includes(p.index) && <span className="tag card">card</span>}
              {!p.alive && <span className="tag ghost">taken E{p.eliminatedEpoch}</span>}
              {p.alive && p.riskStreak >= 2 && <span className="tag streak"><Icon name="flame" size={11} />{p.riskStreak}</span>}
            </span>
            <span className="tile-pips" aria-hidden>
              {pips.map((v, i) => (
                <i key={i} className={v === '1' ? 'on' : v === 'x' ? 'off' : ''} />
              ))}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------- risk history ----------

function History({ snap, name, myIndex, onTarget }: { snap: PublicSnapshot; name: (i: number) => string; myIndex: number; onTarget: (i: number) => void }) {
  const g = snap.game!;
  const cols = 18;
  const hist = g.riskHistory.slice(-cols);
  const start = g.riskHistory.length - hist.length;
  const counts = new Map<number, number>();
  hist.forEach((l) => l?.forEach((i) => counts.set(i, (counts.get(i) ?? 0) + 1)));
  const rows = [...counts.entries()]
    .filter(([i]) => g.players[i].alive)
    .sort((a, b) => g.players[b[0]].riskStreak - g.players[a[0]].riskStreak || b[1] - a[1])
    .slice(0, 14)
    .map(([i]) => i);
  if (myIndex >= 0 && g.players[myIndex].alive && !rows.includes(myIndex)) rows.push(myIndex);
  return (
    <div className="history panel">
      <div className="history-head">
        <h3><Icon name="scroll" /> The list, epoch by epoch</h3>
        <span className="muted small">Holders appear on every list. Innocents come and go.</span>
      </div>
      <div className="hgrid" style={{ gridTemplateColumns: `minmax(120px, 1.4fr) repeat(${hist.length}, minmax(10px, 1fr))` }}>
        <span />
        {hist.map((_, c) => (
          <span key={c} className="hcol">{(start + c) % 5 === 0 ? start + c : ''}</span>
        ))}
        {rows.map((i) => (
          <HistoryRow key={i} i={i} hist={hist} label={name(i)} isMe={i === myIndex} onClick={() => onTarget(i)} />
        ))}
      </div>
      <Deaths snap={snap} name={name} />
    </div>
  );
}

function HistoryRow({ i, hist, label, isMe, onClick }: { i: number; hist: (number[] | null)[]; label: string; isMe: boolean; onClick: () => void }) {
  return (
    <>
      <button className={`hname ${isMe ? 'me' : ''}`} onClick={onClick}>{label}</button>
      {hist.map((l, c) => (
        <span key={c} className={`hcell ${l === null ? 'hidden' : l.includes(i) ? 'on' : ''}`} />
      ))}
    </>
  );
}

function Deaths({ snap, name }: { snap: PublicSnapshot; name: (i: number) => string }) {
  const logs = snap.lastLogs.filter((l) => l.eliminated.length > 0).slice(-5).reverse();
  if (!logs.length) return null;
  return (
    <ul className="deaths">
      {logs.map((l) => (
        <li key={l.epoch}>
          <span className="muted">Epoch {l.epoch}</span> {l.eliminated.map(name).join(', ')} {l.eliminated.length > 1 ? 'were' : 'was'} taken by the curse.
        </li>
      ))}
    </ul>
  );
}

// ---------- the living player's panel ----------

function AlivePanel(props: {
  info: Info;
  snap: PublicSnapshot;
  me: PrivateSnapshot;
  myIndex: number;
  target: number | null;
  setTarget: (i: number | null) => void;
  name: (i: number) => string;
  send: (a: Action, ok: string) => Promise<void>;
  buy: (k: BuyKind) => Promise<void>;
  wallet: Wallet;
  toast: ToastFn;
  refreshMe: () => Promise<void>;
}) {
  const { snap, me, myIndex, target, name, send, buy, info } = props;
  const g = snap.game!;
  const v = me.view!;
  const myPub = g.players[myIndex];
  const listed = g.riskList?.includes(myIndex) ?? false;
  const odds = g.riskList ? curseOdds(listed ? myPub.riskStreak : 0, g.riskList.length, g.cursesActive, g.survivors) : null;
  const pendingPass = [...me.pending].reverse().find((a) => a.t === 'pass') as Extract<Action, { t: 'pass' }> | undefined;
  const accused = me.pending.some((a) => a.t === 'accuse');
  const freePassage = g.event?.kind === 'freePassage';
  const night = g.event?.kind === 'nightMarket';
  const [absence, setAbsence] = useState<number>(v.absenceN ?? 2);
  const targetOk = target !== null && target !== myIndex && g.players[target]?.alive;
  const locked = snap.phase !== 'open'; // Fate is resolving: moves wait for the next epoch
  // Purchases are credited when the epoch resolves, but can be used in the same epoch.
  const credited = (k: string) => me.pending.reduce((n, a) => n + (a.t === 'credit' && a.kind === k ? a.qty : 0), 0);
  const itemsHave = (k: ItemKind) => v.items[k] + credited(k);
  const lanternsLeft = v.lanterns + credited('lantern') - me.pending.filter((a) => a.t === 'lantern').length;
  const passesHave = v.passes + credited('pass');
  const cfg = info.config;
  const ITEM_TEXT = itemText(cfg);
  // Bought counts for the caps: the contract's count, or the engine's plus pending credits, whichever is ahead.
  const oc = me.onchain;
  const passesBought = v.passesBought + credited('pass');
  const lanternsBought = v.lanternsBought + credited('lantern');
  const charmsBought = Math.max(oc?.charmsBought ?? 0, v.charmsBought + credited('charm'));
  const mirrorsBought = Math.max(oc?.mirrorsBought ?? 0, v.mirrorsBought + credited('mirror'));
  const feeWei = snap.chain?.entryFee ? BigInt(snap.chain.entryFee) : null;
  const pct = (bps: number) => `${+(bps / 100).toFixed(2)}%`;

  return (
    <>
      <div className={`panel me-panel ${listed ? 'listed' : ''}`}>
        <div className="me-head">
          <Sigil addr={myPub.addr} size={58} className="me-sigil" />
          <div className="me-id">
            <div className="me-name">{name(myIndex)}</div>
            <div className="muted small">{v.role !== 'none' ? `Secret role: ${v.role}` : 'Villager'}</div>
          </div>
          <div className={`verdict ${listed ? 'bad' : 'ok'}`}>
            {g.riskList === null ? 'List hidden' : listed ? `On the list ${myPub.riskStreak}x in a row` : 'Not on the list'}
          </div>
        </div>
        {odds !== null && (
          <div className="odds">
            <div className="odds-bar"><div style={{ width: `${Math.round(odds * 100)}%` }} /></div>
            <span>Rough odds you hold a curse: <b>{Math.round(odds * 100)}%</b></span>
          </div>
        )}
        <div className="candles" title="Passes left">
          {Array.from({ length: Math.max(passesHave, 0) }, (_, i) => <span key={i} className="candle" />)}
          {passesHave === 0 && <span className="muted small">No passes left</span>}
          <span className="candles-label">{passesHave} pass{passesHave === 1 ? '' : 'es'}{freePassage ? ' (free this epoch)' : ''}</span>
        </div>
      </div>

      <div className="panel">
        <h3><Icon name="cards" /> Pass blind</h3>
        <p className="muted small">If you hold a curse, it moves to the person you pick. If you do not, the pass is simply spent. Nobody is told either way.</p>
        <div className="cards">
          {v.cards.map((c) => (
            <button key={c} className={`card-btn ${pendingPass?.target === c ? 'chosen' : ''}`} disabled={locked || (passesHave < 1 && !freePassage)} onClick={() => send({ t: 'pass', p: myIndex, target: c }, `You will pass to ${name(c)} when the epoch ends.`)}>
              <span className="card-sub">{pendingPass?.target === c ? 'Chosen' : 'Pass to'}</span>
              <Sigil addr={g.players[c].addr} size={46} className="card-sigil" />
              <span className="card-name">{name(c)}</span>
              <span className="card-corner tl">✦</span><span className="card-corner br">✦</span>
            </button>
          ))}
        </div>
        {pendingPass && <p className="small gold">Pass queued to {name(pendingPass.target)}. You can change it until the epoch ends.</p>}
      </div>

      <div className="panel">
        <h3><Icon name="eye" /> Target</h3>
        {target === null ? (
          <p className="muted small">Tap a villager to accuse them or light a lantern on them.</p>
        ) : (
          <p className="small">Selected: <b>{name(target)}</b> {target === myIndex && '(you)'} <button className="link" onClick={() => props.setTarget(null)}>clear</button></p>
        )}
        <div className="row">
          <button className="btn danger" disabled={locked || !targetOk || accused || passesHave < 1} onClick={() => send({ t: 'accuse', p: myIndex, target: target! }, `You accused ${name(target!)}. The answer comes at the end of the epoch.`)}>
            Accuse (stake 1 pass)
          </button>
          <button className="btn" disabled={locked || target === null || !g.players[target]?.alive || lanternsLeft < 1} onClick={() => send({ t: 'lantern', p: myIndex, target: target! }, '')}>
            Lantern ({Math.max(0, lanternsLeft)})
          </button>
        </div>
        <p className="muted small">Right: you take one of their passes. Wrong: your staked pass is burned and nobody gets it. The target is never told.</p>
      </div>

      <div className="panel">
        <h3><Icon name="shield" /> Items</h3>
        <div className="items">
          {ITEM_KINDS.map((k) => (
            <div key={k} className="item">
              <span className="glyph">{ITEM_TEXT[k].glyph}</span>
              <div className="item-text">
                <b>{ITEM_TEXT[k].name}</b> <span className="muted">x{itemsHave(k)}</span>
                <span className="muted small">{ITEM_TEXT[k].text}</span>
              </div>
              <button className="ghost-btn small" disabled={locked || itemsHave(k) < 1 || me.pending.some((a) => a.t === 'useItem' && a.item === k)} onClick={() => send({ t: 'useItem', p: myIndex, item: k }, `${ITEM_TEXT[k].name} will take effect this epoch.`)}>Use</button>
            </div>
          ))}
        </div>
        {v.charmUntil !== null && <p className="small gold">Charm ward active through epoch {v.charmUntil}. Passes can still reach you.</p>}
        {v.mirrorArmedUntil !== null && <p className="small gold">Mirror armed through epoch {v.mirrorArmedUntil}.</p>}
        {v.shieldActive && <p className="small gold">Antidote shield: nothing can land on you this epoch, passes included.</p>}
      </div>

      <div className="panel shop">
        <h3><Icon name="coin" /> Market {night && <span className="chip gold">half price</span>}</h3>
        <div className="shop-grid">
          <ShopRow label="Pass" bought={passesBought} cap={cfg.maxPassPurchases} price={passQuote(me.prices)} locked={locked} onBuy={() => buy('pass')} />
          <ShopRow label="Lantern" bought={lanternsBought} cap={cfg.maxLanterns} price={me.prices?.lantern} locked={locked} onBuy={() => buy('lantern')} />
          <ShopRow label="Charm" bought={charmsBought} cap={cfg.maxCharms} price={me.prices?.charm} locked={locked} onBuy={() => buy('charm')} />
          <ShopRow label="Mirror" bought={mirrorsBought} cap={cfg.maxMirrors} price={me.prices?.mirror} locked={locked} onBuy={() => buy('mirror')} />
        </div>
        <p className="muted small">
          Prices scale with this room's entry fee{feeWei ? ` of ${fmtStrk(feeWei, 3)} STRK` : ''}: a pass starts at {pct(cfg.passBps)} of it and each one after costs {pct(cfg.passStepBps)} more, the lantern stays at {pct(cfg.lanternBps)}, and the second Charm or Mirror costs double the first.
          {' '}Every STRK spent goes into the pot. The market shuts while Fate resolves an epoch.
        </p>
      </div>

      <AntidoteMoney info={info} snap={snap} me={me} wallet={props.wallet} toast={props.toast} refresh={props.refreshMe} alive />

      <div className="panel">
        <h3><Icon name="hourglass" /> While you are away</h3>
        <p className="muted small">A standing order runs with the same rules as a manual move. While the list is hidden (Darkness, Fog) nobody can see a streak, so it passes every epoch.</p>
        <div className="row">
          <span className="small">Pass to a random card if I am on the list</span>
          <select className="input narrow" value={absence} onChange={(e) => setAbsence(Number(e.target.value))} aria-label="epochs in a row">
            {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}x</option>)}
          </select>
          <span className="small">in a row</span>
        </div>
        <div className="row">
          <button className="ghost-btn small" disabled={locked} onClick={() => send({ t: 'setAbsence', p: myIndex, n: absence }, `Standing order set: ${absence} in a row.`)}>{v.absenceN === null ? 'Turn on' : 'Update'}</button>
          {v.absenceN !== null && <button className="link" onClick={() => send({ t: 'setAbsence', p: myIndex, n: null }, 'Standing order off.')}>turn off (now {v.absenceN}x)</button>}
        </div>
      </div>
    </>
  );
}

function ShopRow({ label, bought, cap, price, onBuy, locked }: { label: string; bought: number; cap: number; price?: string; onBuy: () => void; locked: boolean }) {
  const full = bought >= cap;
  return (
    <div className={`shop-row ${full ? 'capped' : ''}`}>
      <div>
        <b>{label}</b>
        <span className="muted small"> {Math.min(bought, cap)}/{cap} bought</span>
      </div>
      <button className="ghost-btn small" disabled={locked || full || !price} onClick={onBuy}>{full ? 'Sold out' : price ? `${fmtStrk(price, 3)} STRK` : '...'}</button>
    </div>
  );
}

// ---------- ghosts ----------

function GhostPanel(props: { snap: PublicSnapshot; me: PrivateSnapshot; myIndex: number; target: number | null; name: (i: number) => string; send: (a: Action, ok: string) => Promise<void> }) {
  const { snap, me, myIndex, target, name, send } = props;
  const g = snap.game!;
  const ok = target !== null && g.players[target]?.alive;
  const haunted = me.pending.some((a) => a.t === 'haunt');
  const predicted = me.pending.some((a) => a.t === 'predict');
  const locked = snap.phase !== 'open';
  const hiddenNext = nextListHidden(g);
  return (
    <div className="panel ghost-panel">
      <h3><Icon name="ghost" /> You are a ghost</h3>
      <p className="muted small">Taken in epoch {g.players[myIndex].eliminatedEpoch}. You still play: haunt the living and predict who carries a curse. Correct predictions earn a share of the Ghost pot, revealed at the end.</p>
      <p className="small">{target === null ? 'Tap a living villager first.' : <>Selected: <b>{name(target)}</b></>}</p>
      <div className="row">
        <button className="btn" disabled={locked || !ok || haunted || hiddenNext} onClick={() => send({ t: 'haunt', p: myIndex, target: target! }, `You will haunt ${name(target!)}: their name joins the next list if there is room.`)}>Haunt</button>
        <button className="btn" disabled={locked || !ok || predicted} onClick={() => send({ t: 'predict', p: myIndex, target: target! }, `Prediction sealed: ${name(target!)}.`)}>Predict holder</button>
      </div>
      {hiddenNext && <p className="muted small">The next list is hidden, so a haunt would do nothing this epoch.</p>}
    </div>
  );
}

// ---------- the Antidote auction and deposits ----------

function AntidoteMoney(props: { info: Info; snap: PublicSnapshot; me: PrivateSnapshot; wallet: Wallet; toast: ToastFn; refresh: () => Promise<void>; alive?: boolean }) {
  const { info, snap, me, wallet, toast, refresh } = props;
  const now = useNow(1000) / 1000;
  // Defaults scale with the room's fee: bid half of it, deposit all of it.
  const roomFee = snap.chain?.entryFee ? Number(BigInt(snap.chain.entryFee) / 10n ** 15n) / 1000 : 0;
  const [bid, setBid] = useState(() => (roomFee > 0 ? String(Math.max(0.001, Math.round(roomFee * 500) / 1000)) : '1'));
  const [deposit, setDeposit] = useState(() => (roomFee > 0 ? String(Math.max(0.001, roomFee)) : '2'));
  const c = snap.chain;
  if (!c || !c.openTime) return null;
  const t = info.timing;
  const from = c.openTime + t.antidoteCommitStart;
  const to = c.openTime + t.antidoteCommitEnd;
  const end = c.openTime + t.antidoteRevealEnd;
  const oc = me.onchain;
  const committed = !!oc?.antidoteCommitted;
  const revealed = !!oc && BigInt(oc.antidoteBid) > 0n;
  const cancelled = c.status === 'cancelled';
  const canWithdraw = !!oc && BigInt(oc.antidoteDeposit) > 0n && !oc.antidoteWithdrawn && (c.antidoteSettled || cancelled) && !!wallet.antidoteWithdraw;
  const over = c.gameOver || snap.phase === 'ended' || snap.phase === 'finishing' || cancelled;
  const winnerIdx = c.antidoteWinner ? c.players.findIndex((a) => BigInt(a) === BigInt(c.antidoteWinner!)) : -1;
  const call = (wait: string, done: string, fn: () => Promise<void>) => walletCall(toast, refresh, wait, done, fn);

  // Ghosts and finished rounds only see the auction when they have a deposit to take back.
  if (!props.alive && !canWithdraw) return null;
  if (!props.alive || over) {
    return (
      <div className="panel">
        <h3><Icon name="coin" /> Antidote deposit</h3>
        <p className="muted small">{c.antidoteVoid || cancelled ? 'The auction ended with no winner. Your whole deposit comes back.' : 'The auction is settled. Take back what is left of your deposit.'}</p>
        <button className="btn" onClick={() => call('Confirm in your wallet', 'Deposit returned.', () => wallet.antidoteWithdraw!(snap.roundId))}>Withdraw {fmtStrk(oc!.antidoteDeposit)} STRK deposit</button>
      </div>
    );
  }
  if (now < from - 3600 && !committed) return null;
  return (
    <div className="panel">
      <h3><Icon name="scroll" /> Antidote auction</h3>
      <p className="muted small">One Antidote exists this round. Sealed bids; the highest bid wins and pays that bid. Losing bids come back in full. A bid that is never revealed loses 10% of its deposit, unless you are taken before the reveals close.</p>
      {now < from && <p className="small">Bidding opens in <b>{fmtSeconds(from - now)}</b>.</p>}
      {now >= from && now < to && !committed && (
        wallet.kind === 'dev' ? (
          <div className="row">
            <input className="input" type="number" min="0.001" step="any" value={bid} onChange={(e) => setBid(e.target.value)} aria-label="bid in STRK" />
            <button className="btn" onClick={() => call('Bidding...', 'Bid placed.', () => wallet.antidoteBid(snap.roundId, Number(bid), Number(bid)))}>Bid</button>
          </div>
        ) : (
          <>
            <div className="row">
              <label className="small">Bid <input className="input narrow" type="number" min="0.001" step="any" value={bid} onChange={(e) => setBid(e.target.value)} /></label>
              <label className="small">Deposit <input className="input narrow" type="number" min="0.001" step="any" value={deposit} onChange={(e) => setDeposit(e.target.value)} /></label>
              <button className="btn" disabled={!(Number(bid) > 0) || Number(deposit) < Number(bid)} onClick={() => call('Confirm in your wallet', 'Bid sealed. Come back to reveal it.', () => wallet.antidoteBid(snap.roundId, Number(bid), Number(deposit)))}>Seal bid</button>
            </div>
            <p className="muted small">The deposit is public, the bid is not: deposit more than you bid to hide it. Bidding closes in {fmtSeconds(to - now)}. The bid is saved in this browser only.</p>
          </>
        )
      )}
      {now >= from && now < to && committed && <p className="small gold">Bid sealed. Reveal it between {fmtSeconds(to - now)} and {fmtSeconds(end - now)} from now.</p>}
      {now >= to && now < end && committed && !revealed && wallet.antidoteReveal && (
        <button className="btn" onClick={() => call('Confirm in your wallet', 'Bid revealed.', () => wallet.antidoteReveal!(snap.roundId, oc!.antidoteBidHash))}>Reveal my bid ({fmtSeconds(end - now)} left)</button>
      )}
      {now >= to && now < end && revealed && <p className="small gold">Revealed: {fmtStrk(oc!.antidoteBid)} STRK. The winner is known in {fmtSeconds(end - now)}.</p>}
      {now >= to && now < end && !committed && <p className="small muted">Bidding is closed. Bids are being revealed.</p>}
      {now >= end && !c.antidoteSettled && <p className="small muted">The auction is closed and settles between epochs.</p>}
      {c.antidoteSettled && <p className="small">{c.antidoteVoid ? 'No winner: every deposit comes back.' : winnerIdx >= 0 ? <>Won by <b>{villageName(c.players[winnerIdx], winnerIdx)}</b>.</> : 'Settled.'}</p>}
      {canWithdraw && <button className="btn" onClick={() => call('Confirm in your wallet', 'Deposit returned.', () => wallet.antidoteWithdraw!(snap.roundId))}>Withdraw deposit</button>}
    </div>
  );
}

// ---------- private notes ----------

function noteText(n: PrivateNote, name: (i: number) => string): { text: string; tone: string } | null {
  switch (n.t) {
    case 'lantern': return { text: `Lantern on ${name(n.target)}: ${n.holds ? 'cursed' : 'clean'}.`, tone: n.holds ? 'bad' : 'good' };
    case 'accusation': return n.correct ? { text: `You were right about ${name(n.target)}. You took one of their passes.`, tone: 'good' } : { text: `${name(n.target)} was clean. Your staked pass is burned.`, tone: 'bad' };
    case 'passesChanged':
      if (n.reason === 'accused') return n.delta < 0 ? { text: 'Someone accused you, and they were right. You lost a pass.', tone: 'bad' } : null;
      if (n.reason === 'darkness') return { text: 'Darkness fell. You gained a pass.', tone: 'info' };
      if (n.reason === 'seer') return { text: 'Your sight returns: one free lantern.', tone: 'good' };
      return { text: 'A purchase arrived.', tone: 'info' };
    case 'mirrorUsed': return { text: `Your mirror shattered: ${name(n.from)} passed you a curse and it bounced back to them.`, tone: 'bad' };
    case 'antidoteUsed': return n.held ? { text: 'You drank the Antidote. You held a curse, and it has moved on. You are shielded through the end of this epoch.', tone: 'good' } : { text: 'You drank the Antidote. You were clean. You are shielded through the end of this epoch.', tone: 'info' };
    case 'carrierSaved': return { text: 'A curse burned out on you and you lived. Your carrier protection is spent.', tone: 'good' };
    case 'prediction': return { text: `Your prediction on ${name(n.target)} was ${n.correct ? 'right' : 'wrong'}.`, tone: n.correct ? 'good' : 'info' };
    case 'rejected': return { text: `Your ${n.action} was not applied: ${n.reason}.`, tone: 'bad' };
  }
}

function NotesPanel({ me, name }: { me: PrivateSnapshot; name: (i: number) => string }) {
  const items = [...me.notes].reverse().flatMap((n, i) => {
    const t = noteText(n.note, name);
    return t ? [{ key: i, epoch: n.epoch, ...t }] : [];
  });
  return (
    <div className="panel notes">
      <h3><Icon name="eye" /> Only you can see this</h3>
      {items.length === 0 ? <p className="muted small">Nothing yet.</p> : (
        <ul>
          {items.slice(0, 14).map((n) => (
            <li key={n.key} className={n.tone}><span className="muted small">E{n.epoch}</span> {n.text}</li>
          ))}
        </ul>
      )}
      <p className="muted small">{me.receipts.length} signed receipts kept. They prove what you sent if Fate ever drops a move.</p>
    </div>
  );
}

// ---------- gathering ----------

function Gathering(props: { info: Info; snap: PublicSnapshot; wallet: Wallet | null; myIndex: number; signedIn: boolean; onJoin: () => void; onSignIn: () => void; toast: ToastFn; refreshMe: () => Promise<void> }) {
  const { snap, myIndex, info } = props;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const c = snap.chain;
  const startsIn = c ? c.startTime * 1000 - now : 0;
  const filled = c ? Math.min(1, c.players.length / Math.max(1, c.minPlayers)) : 0;
  const same = (a: string | undefined, b: string | undefined) => {
    try {
      return !!a && !!b && BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  };
  const creatorIdx = c?.creator ? c.players.findIndex((a) => same(a, c.creator)) : -1;
  const isCreator = !!props.wallet && same(c?.creator, props.wallet.address);
  const full = !!c && c.players.length >= c.maxPlayers;
  // The creator may cancel their own room while it is open and they are alone in it.
  // Like the contract: the one player must be this wallet (house wallets never take a seat).
  const canCancelOwn = isCreator && c?.status === 'open' && c.players.length === 1 && same(c.players[0], props.wallet?.address) && !!props.wallet?.cancelRound;
  return (
    <div className="gathering">
      <div className="summon">
        <svg viewBox="0 0 200 200" className="summon-svg" aria-hidden>
          <circle cx="100" cy="100" r="92" className="sc-outer" />
          <circle cx="100" cy="100" r="80" className="sc-runes" />
          <circle cx="100" cy="100" r="80" className="sc-fill" strokeDasharray={2 * Math.PI * 80} strokeDashoffset={2 * Math.PI * 80 * (1 - filled)} />
          <path className="sc-star" d="M100 30 L141 157 L33 79 L167 79 L59 157 Z" />
        </svg>
        <div className="summon-inner">
          <span className="summon-n">{c?.players.length ?? 0}</span>
          <span className="summon-l">of {c?.maxPlayers} villagers</span>
        </div>
      </div>
      <p className="eyebrow">Round {snap.roundId}</p>
      <h1>The village is gathering</h1>
      {c && (
        <div className="hero-ticker room-terms">
          <span><Icon name="coin" size={16} /> {fmtStrk(c.entryFee, 3)} STRK a seat</span>
          <span><Icon name="people" size={16} /> {c.minPlayers} to {c.maxPlayers} players</span>
          <span><Icon name="crown" size={16} /> {fmtStrk(c.pool, 2)} STRK pot</span>
          {creatorIdx >= 0 && <span><Icon name="flame" size={16} /> Opened by {isCreator ? 'you' : villageName(c.players[creatorIdx], creatorIdx)}</span>}
        </div>
      )}
      <p className="lede">
        {c && c.players.length < c.minPlayers
          ? `The curse needs ${c.minPlayers - c.players.length} more soul${c.minPlayers - c.players.length === 1 ? '' : 's'} before it can be drawn. ${startsIn > 0 ? `Even then, not before ${fmtDuration(startsIn)} from now.` : 'It starts as soon as they arrive.'}`
          : startsIn > 0 && !(info.startWhenFull && c && full) ? `The curses are drawn in ${fmtDuration(startsIn)}.` : 'The curses are being drawn.'}
      </p>
      {c && info.mode === 'starknet' && c.players.length < c.minPlayers && <p className="muted small">If the lobby is not full {fmtSeconds(info.timing.cancelGrace)} after its start time, it closes and every entry fee can be taken back.</p>}
      <StallNotice snap={snap} info={info} wallet={props.wallet} toast={props.toast} refresh={props.refreshMe} />
      {snap.phase === 'starting' && <p className="gold">Drawing the curses from a block hash nobody could know in advance...</p>}
      {myIndex < 0 ? (
        snap.phase === 'lobby' && (full ? <p className="muted">This room is full.</p> : <button className="btn big glow" onClick={props.onJoin} disabled={!c}><Icon name="flame" /> Join for {c ? fmtStrk(c.entryFee, 3) : '...'} STRK</button>)
      ) : props.signedIn ? (
        <p className="good-text"><Icon name="check" size={16} /> You are in. Keep this tab open, or come back when it starts.</p>
      ) : (
        <button className="btn big glow" onClick={props.onSignIn}>Sign in to play</button>
      )}
      {canCancelOwn && (
        <p className="small muted">
          Nobody else has joined yet. You can close your room and take your fee back.{' '}
          <button className="ghost-btn small" onClick={() => walletCall(props.toast, props.refreshMe, 'Confirm in your wallet', 'Room cancelled. Claim your refund.', () => props.wallet!.cancelRound!(snap.roundId))}>Cancel my room</button>
        </p>
      )}
      <div className="arrivals">
        {(c?.players ?? []).map((a, i) => (
          <span key={a} className={`arrival ${i === myIndex ? 'me' : ''}`} style={{ animationDelay: `${Math.min(i, 30) * 25}ms` }}>
            <Sigil addr={a} size={20} />
            {villageName(a, i)}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------- results and verification ----------

function ClaimButton(props: { info: Info; snap: PublicSnapshot; me: PrivateSnapshot | null; wallet: Wallet | null; toast: ToastFn; refreshMe: () => Promise<void>; amount: string }) {
  const { snap, wallet, me, toast } = props;
  const now = useNow(1000) / 1000;
  const c = snap.chain;
  if (!c || !wallet?.claim) return null;
  if (c.status === 'frozen') return <p className="small muted">The owner froze this result to check a challenge. Claims open again once it is resolved.</p>;
  if (c.status !== 'result') return <p className="small muted">The result is being posted on-chain.</p>;
  if (me?.onchain?.claimed) return <p className="small good-text"><Icon name="check" size={14} /> Claimed {fmtStrk(props.amount)} STRK.</p>;
  if (now < c.finalizeAfter) return <button className="btn" disabled>Claim opens in {fmtSeconds(c.finalizeAfter - now)} (challenge window)</button>;
  return <button className="btn" onClick={() => walletCall(toast, props.refreshMe, 'Confirm in your wallet', 'Claimed.', () => wallet.claim!(snap.roundId))}>Claim {fmtStrk(props.amount)} STRK</button>;
}

// ---------- cancelled ----------

function Cancelled(props: { info: Info; snap: PublicSnapshot; me: PrivateSnapshot | null; wallet: Wallet | null; myIndex: number; signedIn: boolean; onSignIn: () => void; toast: ToastFn; refreshMe: () => Promise<void> }) {
  const { snap, me, wallet, myIndex, toast, info } = props;
  const oc = me?.onchain;
  return (
    <div className="results">
      <div className="winner">
        <p className="eyebrow">Round {snap.roundId}</p>
        <h1>This round was cancelled</h1>
        <p className="lede">Every player can take back everything they paid in it: the entry fee, passes, lanterns, items and a winning Antidote bid.</p>
      </div>
      {myIndex >= 0 && (
        <div className="panel your-result">
          <h3>Your refund</h3>
          {!props.signedIn ? (
            <button className="btn" onClick={props.onSignIn}>Sign in to see your refund</button>
          ) : oc?.claimed ? (
            <p className="good-text"><Icon name="check" size={16} /> Refunded {fmtStrk(oc.paid)} STRK.</p>
          ) : (
            <>
              <p>You paid <b>{oc ? fmtStrk(oc.paid) : '...'} STRK</b> into this round.</p>
              {wallet?.claimRefund && <button className="btn" onClick={() => walletCall(toast, props.refreshMe, 'Confirm in your wallet', 'Refund sent.', () => wallet.claimRefund!(snap.roundId))}>Claim refund</button>}
            </>
          )}
        </div>
      )}
      {me && wallet && <AntidoteMoney info={info} snap={snap} me={me} wallet={wallet} toast={toast} refresh={props.refreshMe} />}
    </div>
  );
}

function Results(props: { info: Info; snap: PublicSnapshot; me: PrivateSnapshot | null; wallet: Wallet | null; myIndex: number; name: (i: number) => string; toast: ToastFn; refreshMe: () => Promise<void> }) {
  const { snap, name, myIndex, info } = props;
  const g = snap.game!;
  const res = snap.result;
  const [report, setReport] = useState<{ ok: boolean; epochsChecked: number; errors: string[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const ranking = useMemo(() => res?.ranking ?? (g.winner !== null ? [g.winner, ...[...g.eliminationOrder].reverse()] : []), [res, g]);

  const verify = async () => {
    setChecking(true);
    try {
      const bundle = (await api.bundle(snap.roundId)) as RevealBundle;
      await new Promise((r) => setTimeout(r, 30));
      setReport(verifyBundle(bundle));
    } catch (e) {
      props.toast((e as Error).message, 'bad');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="results">
      <div className="winner">
        <div className="rays" aria-hidden />
        <p className="eyebrow">Round {snap.roundId} is over</p>
        {g.winner !== null && (
          <div className="winner-seal">
            <Icon name="crown" size={44} className="crown" />
            <Sigil addr={g.players[g.winner].addr} size={110} />
          </div>
        )}
        <h1>{g.winner !== null ? name(g.winner) : '...'}{g.winner === myIndex ? ' (you!)' : ''}</h1>
        <p className="lede">was the last one standing after {g.epoch} epochs.</p>
        {res && <p className="winner-pot"><span>{fmtStrk(res.amounts[g.winner!])} STRK</span> from a pot of {fmtStrk(res.pool)} STRK</p>}
      </div>
      {ranking.length >= 3 && (
        <div className="podium">
          {[1, 0, 2].map((place) => {
            const i = ranking[place];
            return (
              <div key={place} className={`pod pod-${place + 1} ${i === myIndex ? 'me' : ''}`}>
                <Sigil addr={g.players[i].addr} size={place === 0 ? 64 : 50} />
                <span className="pod-name">{name(i)}</span>
                {res && <span className="pod-amt">{fmtStrk(res.amounts[i])} STRK</span>}
                <span className="pod-block">{place + 1}</span>
              </div>
            );
          })}
        </div>
      )}
      {myIndex >= 0 && res && (
        <div className="panel your-result">
          <h3>Your result</h3>
          <p>Place {ranking.indexOf(myIndex) + 1} of {g.players.length}. Payout: <b>{fmtStrk(res.amounts[myIndex])} STRK</b></p>
          {props.wallet?.claim && BigInt(res.amounts[myIndex]) > 0n && <ClaimButton {...props} amount={res.amounts[myIndex]} />}
        </div>
      )}
      {props.me && props.wallet && <AntidoteMoney info={info} snap={snap} me={props.me} wallet={props.wallet} toast={props.toast} refresh={props.refreshMe} />}
      <div className="panel">
        <h3><Icon name="check" /> Check the round yourself</h3>
        <p className="muted small">Downloads the full log and replays every epoch in your browser with the same rules the server used. Any changed move, draw or payout breaks the hashes.</p>
        <button className="btn" onClick={verify} disabled={checking || !res}>{checking ? 'Replaying...' : 'Verify this round'}</button>
        {report && (
          <div className={`report ${report.ok ? 'ok' : 'bad'}`}>
            {report.ok ? `All ${report.epochsChecked} epochs check out. Every list, elimination and payout follows from the committed moves and randomness.` : `Problems found: ${report.errors.join('; ')}`}
          </div>
        )}
        {res && <p className="muted small mono">Bundle hash {shortAddr(res.bundleHash)}{info.mode === 'starknet' ? ', posted on-chain' : ''}</p>}
      </div>
      <div className="panel">
        <h3><Icon name="crown" /> Final ranking</h3>
        <ol className="ranking">
          {ranking.slice(0, 30).map((i, place) => (
            <li key={i} className={i === myIndex ? 'me' : ''}>
              <span className="place">{place + 1}</span>
              <span className="rname"><Sigil addr={g.players[i].addr} size={22} />{name(i)}</span>
              <span className="muted small">{g.players[i].alive ? 'survived' : `taken in epoch ${g.players[i].eliminatedEpoch}`}</span>
              <span className="amt">{res ? `${fmtStrk(res.amounts[i])} STRK` : ''}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
