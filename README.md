# The Curse

**A hidden-information survival game on Starknet. Somebody in the village is cursed. Nobody knows who, not even them.**

Live demo (Starknet Sepolia): **https://the-curse-self.vercel.app**
Game contract: [`0x65be5e1cba410ed26e4b58fc448a52952cecdfd506340a01445ee91f6f815f7`](https://sepolia.voyager.online/contract/0x65be5e1cba410ed26e4b58fc448a52952cecdfd506340a01445ee91f6f815f7)

## The game

Players pay an entry fee in STRK and take a seat. The entry fees form the pot.

- **Curses are hidden.** About one villager in fifteen holds a curse. Nobody is told, not even the holder.
- **The At Risk list.** Every epoch, Fate posts a public list. It always contains every curse holder, hidden among random innocents. A name that keeps showing up is probably cursed.
- **Passing blind.** Each epoch you are dealt 3 cards (other villagers). Passing to one moves your curse to them, if you have one. If you do not, the pass is simply spent. You start with 10 passes. Extra passes cost STRK, and each one costs twice the last.
- **Fuses.** Every curse has a secret fuse, and each pass shortens it. When a fuse runs out, its holder is taken, and a new curse appears somewhere in the village.
- **Tools.**
  - A **lantern** privately tells you whether one villager holds a curse.
  - An **accusation** stakes a pass: if you are right you take one of theirs, if wrong you pay one.
  - **Charm** keeps curses off you for an epoch.
  - **Mirror** bounces one pass back.
  - **Smoke** adds decoys to the list.
  - **Antidote:** one per round, sold by sealed-bid auction. Drinking it sends a curse you hold to a random villager.
- **Ghosts keep playing.** A taken player can haunt the living (add a name to the list) and predict holders for a share of the ghost pot.
- **Darkness.** Near the end the list disappears, everyone gets a pass, and fuses burn faster.
- **Payouts.**

  | Share | Goes to |
  |---|---|
  | 35% | the winner |
  | 15% | second place |
  | 10% | third place |
  | 10% | places 4 to 10, split |
  | 10% | hunters |
  | 10% | ghosts |
  | 10% | the treasury |

## Why Starknet

A game where the holder is blind needs someone to hold the secret state. In The Curse that someone is **Fate**, the game server. The contract is built to make Fate accountable, not trusted:

1. **Money never touches the server.** Entry fees, purchases and the Antidote auction all go straight into the contract. Payouts, refunds and cancellations are enforced on-chain.
2. **Moves are locked before the dice exist.** Before an epoch's randomness exists, Fate commits the hash of that epoch's actions and the exact number of on-chain purchases. The contract refuses a commit with the wrong purchase count, so purchases cannot be hidden or invented.
3. **Fate cannot choose the randomness.** Each epoch's randomness is the Poseidon hash of the block right after the commit, readable only 11 blocks later.
4. **The secret is committed up front.** Every secret draw (holders, cards, fuses) also mixes in a round secret. Fate commits to that secret in `start_round`, before the setup block exists. Nobody can rebuild the hidden state from public randomness, and Fate cannot pick a convenient secret afterwards.
5. **Everything is replayable.** Each epoch, Fate posts the hash of the next state and the public list. At the end it posts the payouts plus the hash of a full reveal bundle: moves, secret and every intermediate state. Payouts unlock only after a challenge window.
6. **Exits always exist.** If Fate stalls or freezes, anyone can cancel the round and every player takes back exactly what they paid, Antidote deposits included.

Anyone can check a finished round in two ways. In the browser, the "Verify this round" button downloads the bundle and replays every epoch with the same engine. From the command line, use `scripts/verify-round.ts`, which rebuilds the record from on-chain events and storage.

What you still trust Fate with: during a round, Fate sees the hidden state, as any dealer would. It cannot change the outcome without breaking a commitment that is checked at the end.

## Architecture

```
contracts/          Cairo: CurseGame (escrow, commitments, randomness, auction, payouts) + 35 tests
packages/engine     Deterministic game engine shared by server, verifier and browser (26 tests)
packages/protocol   Session keys and signed actions (players sign moves with a key kept in the browser)
packages/server     Fate: runs rounds, talks to the contract, serves the API and the web app
packages/sim        Balance simulator
apps/web            React + Vite front end (Argent X or Braavos through get-starknet)
scripts/            deploy, test players, round verifier, chain status
```

Each round runs through these steps:

1. `create_round`: players `join` and pay.
2. `start_round`: carries the secret commitment.
3. `open_round`
4. Each epoch, `commit_epoch` posts the actions hash and purchase count. Then `finalize_epoch` posts the randomness, the state hash, the public list and the eliminations.
5. `submit_result`: carries the bundle hash and the payouts.
6. The challenge window passes. Then players `claim`, and the treasury share is claimed with `claim_treasury`.

### House players (demo only)

The public demo runs with `MIN_PLAYERS = 4`, so a single visitor cannot fill a table alone. When at least one real player waits in a lobby that is short of the minimum, the server's house wallets join until it is full, then play like any bot. They use public information plus their own private view only (`packages/server/src/bots.ts`, `house.ts`). They are marked "(bot)" in the UI, they claim their own payouts, and a daily cap limits how many rounds they fill.

## Proof run on Sepolia

Round 1 on the contract above, played by 8 real Sepolia accounts through the API:

- 27 epochs, 2 purchases and an 8.5 STRK pot. Two sealed Antidote bids were voided when both bidders died before revealing, and both deposits came back in full.
- Every payout claimed, then the treasury share. The contract balance went back to 0.
- `node scripts/verify-round.ts 1`: all 27 epochs, the secret commitment, every purchase and every payout check out. The bundle hash matches the one posted on-chain.

## Run it

Requirements: Node 24+, and for the contracts [Scarb](https://docs.swmansion.com/scarb/) 2.22.

```bash
npm install
npm test                      # engine tests
cd contracts && scarb cairo-test && cd ..

# Local mode: no chain, 59 bots fill the room, play at http://localhost:8820
npm run build && npm run server
```

Starknet mode, on Sepolia:

```bash
cp .env.example .env          # fill RPC_URL, then:
node scripts/new-account.ts   # creates a deployer account, fund it with Sepolia STRK
(cd contracts && scarb build)
node scripts/deploy.ts        # declares and deploys CurseGame, writes the addresses to .env
MODE=starknet npm run server
```

Verify any finished round:

```bash
node scripts/verify-round.ts <round> [server url]
```

## License

MIT
