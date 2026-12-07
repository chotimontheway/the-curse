import { useEffect } from 'react';
import { fmtEvery, fmtSeconds } from './api.ts';
import type { Info } from './api.ts';

export function HowTo({ info, onClose }: { info: Info; onClose: () => void }) {
  const c = info.config;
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
          <li><b>Join.</b> Pay {c.entryFee} STRK to take a seat. {c.minPlayers} to {c.maxPlayers} players per round. The entry fees form the pot.</li>
          <li><b>Curses are hidden.</b> About one villager in {c.curseDivisor} holds a curse. Nobody is told, including the holder.</li>
          <li><b>Read the list.</b> Every {fmtEvery(info.epochMs)} an At Risk list is posted. It always includes every holder, plus random innocents. A name that keeps appearing epoch after epoch is probably cursed.</li>
          <li><b>Pass blind.</b> You get {c.freePasses} passes. Each epoch you are dealt 3 cards (other villagers). Passing to a card moves your curse to them, if you have one. If you do not, the pass is just spent. You can buy up to {c.maxPassPurchases} more; each costs twice the last.</li>
          <li><b>Fuses.</b> Each curse has a secret fuse. Every pass shortens it. When it runs out, whoever holds it is taken. A new curse then appears somewhere in the village.</li>
          <li><b>Lanterns and accusations.</b> A lantern privately tells you whether one villager (or you) holds a curse. Accusing stakes a pass: if right, you take one of theirs; if wrong, you pay one.</li>
          <li><b>Items.</b> Charm keeps every curse off you for an epoch, Mirror bounces one pass back, Smoke adds decoys to the list. Each item doubles in price every time you buy one. One Antidote per round is sold by sealed auction: drinking it sends a curse you hold to a random villager.</li>
          <li><b>Ghosts keep playing.</b> When you are taken you become a ghost: haunt the living (add their name to the list) and predict holders for a share of the Ghost pot.</li>
          <li><b>Darkness.</b> When {c.darknessAt} or fewer remain, the list disappears, everyone gets a pass and fuses burn faster. Standing orders then pass every epoch.</li>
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
