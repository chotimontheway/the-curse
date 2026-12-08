import { useEffect, useMemo, useState } from 'react';
import { fmtStrk, fmtEvery, isHouseCreator, isTestnet, playerRoomsOpen, fmtLocalTime } from './api.ts';
import type { Info, RoomBounds, RoundListItem } from './api.ts';
import type { CreateRoomParams, Wallet } from './wallet.ts';
import { Icon, Sigil } from './Sigil.tsx';
import { CreateRoom, roomBounds, myLiveRoom } from './CreateRoom.tsx';

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  if (d) return `${d}d ${Math.floor((s % 86400) / 3600)}h`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

const PHASE_LABEL: Record<string, string> = {
  lobby: 'Gathering',
  starting: 'Drawing curses',
  open: 'Live',
  resolving: 'Live',
  finishing: 'Final count',
  ended: 'Ended',
  cancelled: 'Cancelled',
};

// ---------- the night scene behind the hero ----------

const HOUSES: { x: number; w: number; h: number; roof: 'gable' | 'spire' | 'flat' | 'tower'; win: [number, number][] }[] = [
  { x: 0, w: 70, h: 70, roof: 'gable', win: [[18, 30], [42, 30]] },
  { x: 66, w: 54, h: 96, roof: 'gable', win: [[16, 40], [16, 66]] },
  { x: 118, w: 84, h: 62, roof: 'flat', win: [[14, 26], [38, 26], [60, 26]] },
  { x: 200, w: 46, h: 150, roof: 'spire', win: [[17, 60]] },
  { x: 244, w: 76, h: 84, roof: 'gable', win: [[16, 38], [46, 38]] },
  { x: 318, w: 58, h: 112, roof: 'tower', win: [[20, 34], [20, 64]] },
  { x: 374, w: 90, h: 68, roof: 'gable', win: [[18, 30], [56, 30]] },
  { x: 462, w: 60, h: 100, roof: 'gable', win: [[20, 44]] },
  { x: 520, w: 80, h: 74, roof: 'flat', win: [[14, 30], [50, 30]] },
];
const CURSED_WINDOW = '11-1';

function Scene() {
  const embers = useMemo(
    () => Array.from({ length: 26 }, (_, i) => ({ left: (i * 37) % 100, delay: (i * 0.73) % 9, dur: 7 + ((i * 1.7) % 6), size: 2 + (i % 3) })),
    [],
  );
  return (
    <div className="scene" aria-hidden>
      <div className="stars" />
      <div className="moon"><span className="crater c1" /><span className="crater c2" /><span className="crater c3" /></div>
      <svg className="crows" viewBox="0 0 200 60">
        <path className="crow k1" d="M0 10 q6 -6 12 0 q6 -6 12 0" />
        <path className="crow k2" d="M30 22 q4 -4 8 0 q4 -4 8 0" />
        <path className="crow k3" d="M60 6 q5 -5 10 0 q5 -5 10 0" />
      </svg>
      <div className="fog f1" />
      <svg className="skyline" viewBox="0 0 1200 160" preserveAspectRatio="xMidYMax slice">
        <path className="hill" d="M0 140 Q150 118 300 132 T600 126 T900 134 T1200 124 V160 H0Z" />
        {[...HOUSES, ...HOUSES.map((h) => ({ ...h, x: h.x + 600 }))].map((h, hi) => {
          const top = 160 - h.h;
          const roof =
            h.roof === 'gable' ? `M${h.x - 4} ${top} L${h.x + h.w / 2} ${top - h.w * 0.42} L${h.x + h.w + 4} ${top} Z` :
            h.roof === 'spire' ? `M${h.x} ${top} L${h.x + h.w / 2} ${top - 70} L${h.x + h.w} ${top} Z` :
            h.roof === 'tower' ? `M${h.x - 3} ${top} L${h.x - 3} ${top - 12} L${h.x + 8} ${top - 12} L${h.x + 8} ${top - 6} L${h.x + h.w - 8} ${top - 6} L${h.x + h.w - 8} ${top - 12} L${h.x + h.w + 3} ${top - 12} L${h.x + h.w + 3} ${top} Z` :
            `M${h.x} ${top} L${h.x + h.w} ${top} L${h.x + h.w} ${top - 6} L${h.x} ${top - 6} Z`;
          return (
            <g key={hi}>
              <path className="house" d={roof} />
              <rect className="house" x={h.x} y={top} width={h.w} height={h.h} />
              {h.roof === 'spire' && <path className="cross" d={`M${h.x + h.w / 2} ${top - 70} v-12 M${h.x + h.w / 2 - 5} ${top - 77} h10`} />}
              {h.win.map(([wx, wy], wi) => (
                <rect
                  key={wi}
                  className={`win ${`${hi}-${wi}` === CURSED_WINDOW ? 'cursed' : ''}`}
                  style={{ animationDelay: `${(hi * 1.3 + wi * 0.7) % 5}s` }}
                  x={h.x + wx}
                  y={top + wy}
                  width="9"
                  height="13"
                  rx="1"
                />
              ))}
            </g>
          );
        })}
      </svg>
      <div className="fog f2" />
      <div className="embers">
        {embers.map((e, i) => (
          <i key={i} style={{ left: `${e.left}%`, animationDelay: `${e.delay}s`, animationDuration: `${e.dur}s`, width: e.size, height: e.size }} />
        ))}
      </div>
    </div>
  );
}

const NOTICE = [
  { n: 'Pale Heron 12', a: '0x5e1a77', s: 1 },
  { n: 'Ashen Widow 3', a: '0x77b2c1', s: 2 },
  { n: 'Moth Ferryman 77', a: '0x9c4d03', s: 6 },
  { n: 'Grim Weaver 40', a: '0x31f0e9', s: 1 },
  { n: 'Salt Hermit 9', a: '0xa2e85b', s: 3 },
];

function Notice() {
  return (
    <div className="notice">
      <span className="nail" />
      <div className="notice-head">
        <span>By order of Fate</span>
        <b>At Risk</b>
        <span>Epoch XLI</span>
      </div>
      <ol className="notice-list">
        {NOTICE.map((r) => (
          <li key={r.n} className={r.s >= 5 ? 'hot' : ''}>
            <Sigil addr={r.a} size={26} />
            <span className="nn">{r.n}</span>
            <span className="ns">{'I'.repeat(Math.min(r.s, 6))}</span>
          </li>
        ))}
      </ol>
      <p className="notice-foot">One of these names carries the curse. Which has been posted too long?</p>
      <span className="seal">✠</span>
    </div>
  );
}

// ---------- lobby ----------

function sameAddr(a: string, b: string): boolean {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
}

export function Lobby(props: {
  info: Info;
  rooms: RoomBounds | null;
  rounds: RoundListItem[];
  wallet: Wallet | null;
  onOpen: (id: string) => void;
  onJoin: (id: string) => void;
  onCreate: (p: CreateRoomParams) => Promise<boolean>;
  onConnect: () => void;
  onHowTo: () => void;
  toast: (t: string, tone?: 'info' | 'bad' | 'good') => void;
}) {
  const { info, rounds, onOpen, onJoin, wallet } = props;
  const now = useNow();
  const cfg = info.config;
  const [creating, setCreating] = useState(false);
  const bounds = roomBounds(info, props.rooms, rounds);
  const mine = (r: RoundListItem) => !!wallet && !!r.creator && sameAddr(r.creator, wallet.address);
  const seated = (r: RoundListItem) => !!wallet && (r.seated ?? []).some((a) => sameAddr(a, wallet.address));
  // A room this wallet created or already sits in: open it, never join it again.
  const house = isHouseCreator(info, wallet?.address);
  // House wallets create rooms without a seat, so only a real seat counts for them.
  const inRoom = (r: RoundListItem) => seated(r) || (mine(r) && !house);
  const capped = bounds.full && !house;
  // When only the operator opens rooms, nobody sees a Create button.
  const playersOpen = playerRoomsOpen(info, props.rooms);
  const fullStarts = info.startWhenFull === true;
  const myLive = myLiveRoom(info, rounds, wallet?.address);
  const gathering = rounds.filter((r) => r.phase === 'lobby');
  // The next room to start, among the rooms already open (the owner opens them up to days ahead).
  const ahead = gathering.map((r) => r.startTime).filter((t) => t * 1000 > now);
  const nextAt = ahead.length ? Math.min(...ahead) : null;
  const live = rounds.filter((r) => ['starting', 'open', 'resolving', 'finishing'].includes(r.phase));
  const done = rounds.filter((r) => r.phase === 'ended' || r.phase === 'cancelled').slice(0, 8);
  // The hero advertises the room closest to starting that this wallet can still join:
  // most seats taken, then the earliest start.
  const next = [...gathering].filter((r) => r.players < r.maxPlayers && !inRoom(r)).sort((a, b) => b.players - a.players || a.startTime - b.startTime)[0];
  const nextIn = next ? next.startTime * 1000 - now : 0;
  const createBtn = (big: boolean) => playersOpen && (
    <button
      className={big ? `${next ? 'ghost-btn' : 'btn glow'} big` : 'ghost-btn small'}
      disabled={capped}
      title={capped ? `All ${bounds.maxLive} room slots are in play` : myLive ? `You already have a live room (round ${myLive.id}): one per wallet` : 'Open a room with your own fee and size'}
      onClick={() => setCreating(true)}
    >
      <Icon name="flame" size={big ? 18 : 14} /> Create a room
    </button>
  );

  return (
    <div className="lobby">
      <section className="hero">
        <Scene />
        <div className="hero-copy">
          <p className="eyebrow"><span className="pulse-dot" /> A hidden-information survival game on Starknet</p>
          <h1 className="title">
            <span className="t1">Somebody in this village</span>
            <span className="t2">is <em>cursed</em>.</span>
          </h1>
          <p className="subtitle">Nobody knows who. Not even them.</p>
          <p className="lede">
            Every {fmtEvery(info.epochMs)} Fate nails a list of names to the square. Every real holder is on it, hidden among innocents.
            When a fuse burns out, its holder is gone. Spend your {cfg.freePasses} passes to send away a curse you might not even have.
            <b> Last one standing takes {cfg.payoutBps.first / 100}% of the pot.</b>
          </p>
          <div className="hero-cta">
            {next && (
              <button className="btn big glow" onClick={() => onJoin(next.id)}>
                <Icon name="flame" /> Join round {next.id} · {fmtStrk(next.entryFee, 3)} STRK
              </button>
            )}
            {createBtn(true)}
            <button className="ghost-btn big" onClick={props.onHowTo}><Icon name="scroll" /> How it works</button>
          </div>
          {(!playersOpen || nextAt !== null) && (
            <p className="small muted schedule-note">
              {!playersOpen && <>Rooms open at scheduled times. Follow <a href="https://x.com/moonshiftlabs" target="_blank" rel="noreferrer">@moonshiftlabs</a> on X for the next one. </>}
              {nextAt !== null && <><Icon name="hourglass" size={14} /> Next room: <b>{fmtLocalTime(nextAt)}</b> your time (in {fmtDuration(nextAt * 1000 - now)}).</>}
            </p>
          )}
          {next && (
            <div className="hero-ticker">
              <span><Icon name="coin" size={16} /> {fmtStrk(next.entryFee, 3)} STRK a seat</span>
              <span><Icon name="people" size={16} /> {next.players}/{next.maxPlayers} gathered ({next.minPlayers} to {next.maxPlayers} players)</span>
              <span><Icon name="coin" size={16} /> {fmtStrk(next.pool, 0)} STRK pot</span>
              <span><Icon name="hourglass" size={16} /> {next.players < next.minPlayers ? `${next.minPlayers - next.players} more needed` : nextIn > 0 ? `curses drawn in ${fmtDuration(nextIn)}` : 'drawing now'}</span>
            </div>
          )}
          {info.mode === 'starknet' && isTestnet(info) && (
            <p className="small muted">
              Starknet Sepolia testnet: get test STRK from the <a href="https://starknet-faucet.vercel.app/" target="_blank" rel="noreferrer">faucet</a>.
              {(info.houseAddresses?.length ?? 0) > 0 && ` Alone in a small room? Once you join, house bots fill the table up to its minimum. They are marked "(bot)" and see only what a player sees.`}
            </p>
          )}
        </div>
        <div className="hero-side">
          <Notice />
        </div>
      </section>

      <section className="steps-strip">
        <div className="step">
          <span className="step-no">I</span>
          <Icon name="scroll" size={30} />
          <h3>Read the list</h3>
          <p>Holders appear on every list. Innocents come and go. A name that keeps showing up is a name to fear, even if it is yours.</p>
        </div>
        <div className="step">
          <span className="step-no">II</span>
          <Icon name="cards" size={30} />
          <h3>Pass blind</h3>
          <p>Each epoch you are dealt three villagers. Passing moves your curse to one of them, if you have one. Nobody is told either way.</p>
        </div>
        <div className="step">
          <span className="step-no">III</span>
          <Icon name="crown" size={30} />
          <h3>Outlast everyone</h3>
          <p>Fuses burn down, the village thins, darkness falls. The last villager standing takes {cfg.payoutBps.first / 100}% of the pot.</p>
        </div>
      </section>

      <section className="rounds">
        <div className="section-head">
          <h2>Rounds</h2>
          <div className="section-tools">
            <span className="muted small">{live.length} live · {gathering.length} gathering{playersOpen && Number.isFinite(bounds.maxLive) ? ` · ${bounds.live} of ${bounds.maxLive} room slots in play` : ''}</span>
            {createBtn(false)}
          </div>
        </div>
        {gathering.length + live.length + done.length === 0 && <p className="muted">{playersOpen ? 'No rounds yet. Create the first room.' : 'No rounds yet. The first room opens at a scheduled time.'}</p>}
        <div className="round-grid">
          {[...gathering, ...live, ...done].map((r) => {
            const startsIn = r.startTime * 1000 - now;
            const isLive = ['starting', 'open', 'resolving', 'finishing'].includes(r.phase);
            const fill = r.phase === 'lobby' ? r.players / r.maxPlayers : r.survivors !== null ? r.survivors / Math.max(1, r.players) : 0;
            return (
              <article key={r.id} className={`round-card ${r.phase} ${isLive ? 'live' : ''}`} onClick={() => onOpen(r.id)}>
                <header>
                  <span className="round-no">Round {r.id}{mine(r) && <span className="chip gold rc-mine">yours</span>}</span>
                  <span className={`chip ${r.phase === 'lobby' ? 'gold' : isLive ? 'red' : ''}`}>{isLive && <span className="pulse-dot" />}{PHASE_LABEL[r.phase] ?? r.phase}</span>
                </header>
                <div className="rc-pot">
                  <span className="rc-pot-v">{fmtStrk(r.pool, 0)}</span>
                  <span className="rc-pot-l">STRK pot</span>
                </div>
                <div className="rc-bar"><div style={{ width: `${Math.round(fill * 100)}%` }} /></div>
                <dl>
                  <div><dt>Entry fee</dt><dd>{fmtStrk(r.entryFee, 3)} STRK</dd></div>
                  <div><dt>Players</dt><dd>{r.minPlayers} to {r.maxPlayers}</dd></div>
                  <div><dt>{r.phase === 'lobby' ? 'Gathered' : 'Alive'}</dt><dd>{r.survivors !== null && r.phase !== 'lobby' ? `${r.survivors} / ${r.players}` : `${r.players} / ${r.maxPlayers}`}</dd></div>
                  {r.phase === 'lobby' && (
                    <div><dt>Starts</dt><dd>{startsIn > 86_400_000 ? fmtLocalTime(r.startTime) : r.players < r.minPlayers ? `needs ${r.minPlayers - r.players} more` : startsIn > 0 && !(fullStarts && r.players >= r.maxPlayers) ? `in ${fmtDuration(startsIn)}` : 'any moment'}</dd></div>
                  )}
                  {r.epoch !== null && r.phase !== 'lobby' && <div><dt>Epoch</dt><dd>{r.epoch}</dd></div>}
                </dl>
                <footer>
                  {r.phase === 'lobby' && inRoom(r) ? (
                    <button className="btn" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>Open</button>
                  ) : (
                    <>
                      {r.phase === 'lobby' && r.players < r.maxPlayers && <button className="btn" onClick={(e) => { e.stopPropagation(); onJoin(r.id); }}>Join</button>}
                      <button className="ghost-btn" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>{r.phase === 'ended' ? 'Results' : 'Watch'}</button>
                    </>
                  )}
                </footer>
              </article>
            );
          })}
        </div>
      </section>

      {creating && playersOpen && (
        <CreateRoom info={info} rooms={props.rooms} rounds={rounds} wallet={wallet} onCreate={props.onCreate} onConnect={props.onConnect} onOpen={onOpen} onClose={() => setCreating(false)} />
      )}

      <section className="pillars">
        <div>
          <Icon name="eye" size={26} />
          <h3>Blind</h3>
          <p>No one is told they hold a curse. You read the list, track who keeps showing up, and decide when to spend a pass.</p>
        </div>
        <div>
          <Icon name="hourglass" size={26} />
          <h3>Fair draws</h3>
          <p>Moves are committed on-chain before the randomness exists. The randomness comes from a block hash nobody can know in advance.</p>
        </div>
        <div>
          <Icon name="check" size={26} />
          <h3>Checkable</h3>
          <p>When a round ends the full log is published. Your browser replays every epoch and confirms nothing was faked.</p>
        </div>
      </section>
    </div>
  );
}
