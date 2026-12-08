import { useEffect } from 'react';
import { fmtEvery, fmtSeconds, weiToStrk, playerRoomsOpen } from './api.ts';
import type { Info } from './api.ts';

export function HowTo({ info, onClose }: { info: Info; onClose: () => void }) {
  const c = info.config;
  const r = info.rooms;
  const playersOpen = playerRoomsOpen(info, r ?? null);
  const pct = (bps: number) => `${+(bps / 100).toFixed(2)}%`;
  const passSteps = Array.from({ length: Math.min(c.maxPassPurchases, 5) }, (_, i) => pct(c.passBps + c.passStepBps * i)).join(', ');
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [onClose]);
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="How to play" onClick={(e) => e.stopPropagation()}>
        <button className="modal-x" onClick={onClose} aria-label="Close">×</button>
        <h2>How to play</h2>
        <ol className="steps">
          <li>
            <b>Rooms.</b> Every room sets its own entry fee and size
            {r ? `: ${weiToStrk(r.minEntryFee)} to ${weiToStrk(r.maxEntryFee)} STRK a seat, ${r.minPlayersFloor} to ${r.maxPlayersCap} players` : ''}. The entry fees form the pot.
            {' '}{playersOpen ? (
              <>Anyone can create a room: the creator takes its first seat and pays its fee{r ? `. A player can open a room while fewer than ${r.maxLiveRounds} rooms are in play` : ''}, and each wallet may have one live room of its own at a time.</>
            ) : (
              <>Rooms open at scheduled times, and anyone can take a seat until a room is full.</>
            )}
            {' '}A room starts once its minimum has joined and its start time has passed{info.startWhenFull ? ', or as soon as it is full' : ''}. If it never fills, it can be cancelled {fmtSeconds(info.timing.cancelGrace)} after its start time and every fee comes back.
          </li>
          <li><b>Curses are hidden.</b> About one villager in {c.curseDivisor} holds a curse. Nobody is told, including the holder.</li>
          <li><b>Read the list.</b> Every {fmtEvery(info.epochMs)} an At Risk list is posted. It always includes every holder, plus random innocents. A name that keeps appearing epoch after epoch is probably cursed.</li>
          <li><b>Pass blind.</b> You get {c.freePasses} passes. Each epoch you are dealt 3 cards (other villagers). Passing to a card moves your curse to them, if you have one. If you do not, the pass is just spent. You can buy up to {c.maxPassPurchases} more. Prices are shares of the room's entry fee: the first extra pass costs {pct(c.passBps)} and each one after costs {pct(c.passStepBps)} more ({passSteps}).</li>
          <li>
            <b>Fuses and splits.</b> Each curse has a secret fuse. Every pass shortens it. When it runs out, whoever holds it is taken, and a new curse appears somewhere in the village.
            A curse that nobody moves for {plural(c.splitAfterEpochs, 'epoch')} splits: a twin lands on a random villager. Splits never push the count above one curse for every {c.curseCapDivisor} survivors, rounded up.
            {c.incubationEpochs > 0 && ` After a move, a curse cannot move again for ${plural(c.incubationEpochs, 'epoch')}.`}
          </li>
          <li>
            <b>Lanterns and accusations.</b> A lantern privately tells you whether one villager (or you) holds a curse. Lanterns cost a flat {pct(c.lanternBps)} of the entry fee, up to {c.maxLanterns} per round.
            Accusing stakes a pass: if right, you take one of theirs; if wrong, you lose it. It is burned, nobody gets it, and the target is never told.
          </li>
          <li>
            <b>Items.</b> A <b>Charm</b> is a ward for {plural(c.charmEpochs, 'epoch')} against curses that arrive by chance: new curses, splits, Whirlwind and Antidote redirects. It does not stop a pass. If every clean villager is warded, the round's last curse (when no other is left) or a curse sent off by the Antidote may still land on a charmed player.
            A <b>Mirror</b> lasts {plural(c.mirrorEpochs, 'epoch')}: the next curse passed to you bounces back to the sender, and you learn who sent it.
            You can buy up to {c.maxCharms} Charms and {c.maxMirrors} Mirrors per round, and the second costs double the first (a Charm {pct(c.charmBps)} then {pct(c.charmBps * 2)} of the entry fee, a Mirror {pct(c.mirrorBps)} then {pct(c.mirrorBps * 2)}).
            One <b>Antidote</b> per round is sold by sealed auction. Drinking it sends a curse you hold to a random villager, tells you whether you held one, and shields you from everything for the rest of that epoch and the whole next one, passes included. Nothing ever breaks that shield.
          </li>
          <li><b>Ghosts keep playing.</b> When you are taken you become a ghost: haunt the living (add their name to the list) and predict holders for a share of the Ghost pot.</li>
          <li><b>Darkness.</b> When {c.darknessAt} or fewer remain (in a small room, half its minimum, at least 2), the list disappears, everyone gets a pass and fuses burn faster. At least {plural(c.darknessCurses, 'curse')} stay in play while enough villagers survive. Standing orders then pass every epoch.</li>
          <li><b>Payouts.</b> Winner {c.payoutBps.first / 100}%, second {c.payoutBps.second / 100}%, third {c.payoutBps.third / 100}%, places 4 to 10 share {c.payoutBps.places4to10 / 100}%, hunters {c.payoutBps.hunters / 100}%, ghosts {c.payoutBps.ghosts / 100}%, treasury {c.payoutBps.treasury / 100}%.</li>
        </ol>
        <h3>Why you can trust the draw</h3>
        <p className="muted">
          A server called Fate holds the secret state, because a blind holder means somebody has to. Fate cannot cheat quietly: before the first draw it commits to a
          secret that is mixed into every draw, it commits each epoch's moves and purchases on-chain before the randomness exists, the randomness comes from a later
          block hash, every state is committed as a hash, and the full log is published at the end so anyone can replay the round. Payouts unlock only after a
          {' '}{fmtSeconds(info.timing.challengeSeconds)} challenge window. If Fate ever stops, anyone can cancel the round and every player takes back what they paid.
        </p>
      </div>
    </div>
  );
}
