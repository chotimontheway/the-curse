# The Curse

**A hidden-information survival game on Starknet. Somebody in the village is cursed. Nobody knows who, not even them.**

Live demo (Starknet Sepolia): **https://curse.moonshiftlabs.xyz**
Game contract: [`0x6de9fec10b188a30f289653ded654926aefe8bf05a7fb854ee187ae1ff527d5`](https://sepolia.voyager.online/contract/0x6de9fec10b188a30f289653ded654926aefe8bf05a7fb854ee187ae1ff527d5)

## The game

Anyone can open a room with its own entry fee (in STRK) and its own minimum and maximum number of players. The creator takes the first seat. Everyone who joins pays the room's fee, and the fees form the pot. Each wallet may have one live room of its own at a time.

- **Curses are hidden.** About one villager in fifteen holds a curse. Nobody is told, not even the holder.
- **The At Risk list.** Every epoch, Fate posts a public list. It always contains every curse holder, hidden among random innocents. A name that keeps showing up is probably cursed.
- **Passing blind.** Each epoch you are dealt 3 cards (other villagers). Passing to one moves your curse to them, if you have one. If you do not, the pass is simply spent. You start with 10 passes on the demo (12 in the full game). You can buy up to 5 more: they cost 0.2, 0.3, 0.4, 0.5 and 0.6 times the room's entry fee.
- **Fuses.** Every curse has a secret fuse, and each pass shortens it. When a fuse runs out, its holder is taken, and a new curse appears somewhere in the village.
- **Splits.** A curse that nobody passes for a few epochs splits in two, up to a cap that depends on how many villagers are left. Holding a curse quietly makes things worse for everyone.
- **Tools.**
  - A **lantern** privately tells you whether one villager holds a curse. It costs 0.3 times the fee, at most 3 per round.
  - An **accusation** stakes a pass: if you are right you take one of theirs, if wrong your pass is burned.
  - **Charm** wards you for 3 epochs against curses that arrive by chance: new curses, splits, Whirlwind and Antidote redirects. It does not stop a pass.
  - **Mirror** bounces the next pass sent to you within 3 epochs back to the sender, and tells you who sent it.
  - Charms and Mirrors cost 0.3 and 0.4 times the fee, the second one double, at most 2 of each per round.
  - **Antidote:** one per round, sold by sealed-bid auction. Drinking it sends a curse you hold to a random villager, tells you whether you held one, and shields you from everything, passes included, for the rest of that epoch and the next.
- **Ghosts keep playing.** A taken player can haunt the living (add a name to the list) and predict holders for a share of the ghost pot.
- **Darkness.** Near the end the list disappears, everyone gets a pass, fuses burn faster, and at least 2 curses stay in play while enough villagers are left.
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
6. **Exits always exist.** If Fate stalls or freezes, anyone can cancel the round and every player takes back exactly what they paid, Antidote deposits included. The one exception: a sealed bid that was never revealed in an auction that already settled still loses 10% of its deposit, the same rule as in a finished round.

Anyone can check a finished round in two ways. In the browser, the "Verify this round" button downloads the bundle and replays every epoch with the same engine. From the command line, use `scripts/verify-round.ts`, which rebuilds the record from on-chain events and storage.

What you still trust Fate with: during a round, Fate sees the hidden state, as any dealer would. It cannot change the outcome without breaking a commitment that is checked at the end.

## Architecture

```
contracts/          Cairo: CurseGame (rooms, escrow, commitments, randomness, auction, payouts) + 104 tests
packages/engine     Deterministic game engine shared by server, verifier and browser (31 tests)
packages/protocol   Session keys and signed actions (players sign moves with a key kept in the browser)
packages/server     Fate: runs rounds, talks to the contract, serves the API and the web app (10 tests)
packages/sim        Balance simulator (cli.ts) and item balance experiments (balance.ts)
apps/web            React + Vite front end (Argent X or Braavos through get-starknet)
scripts/            deploy, test players, round verifier, chain status, room bounds, open room
```

Each round runs through these steps:

1. `create_round(start_time, entry_fee, min_players, max_players)`: the creator joins as player 0, then players `join` and pay the room's fee.
2. `start_round`: carries the secret commitment.
3. `open_round`
4. Each epoch, `commit_epoch` posts the actions hash and purchase count. Then `finalize_epoch` posts the randomness, the state hash, the public list and the eliminations.
5. `submit_result`: carries the bundle hash and the payouts.
6. The challenge window passes. Then players `claim`, and the treasury share is claimed with `claim_treasury`.

Room limits come from the contract config: entry fee bounds, a player floor and cap, how far ahead a room may start, and how many rooms may be live at once (8 on the demo). The owner and Fate are exempt from the live room limits, so the server's house room can always open. Shop prices are basis points of each room's own fee. The owner can move the treasury with `set_treasury`.

### House players (demo only)

The public demo rooms need at least 4 players, so a single visitor cannot fill a table alone. When at least one real player waits in a lobby that is short of the minimum, the server's house wallets join until it is full, then play like any bot. They use public information plus their own private view only (`packages/server/src/bots.ts`, `house.ts`). They are marked "(bot)" in the UI, they claim their own payouts, and a daily cap limits how many rounds they fill. The server refuses to run house players on mainnet.

## Proof run on Sepolia

Round 2 on the contract above, played by 8 real Sepolia accounts through the live site's API. One account created the room (1 STRK, 4 to 8 players) and took seat 0, and seven more joined:

- 27 epochs, 3 purchases (a pass, a Charm, and the winning Antidote bid) and a 9 STRK pot. Two sealed Antidote bids were both revealed; the 0.5 STRK bid won, its holder drank it, and both bidders took back their deposits.
- Every payout claimed (8.1 STRK, 90% of the pot), then the treasury share. The contract balance went back to 0.
- `node scripts/verify-round.ts 2`: all 27 epochs, the secret commitment, every purchase and every payout check out. The bundle hash matches the one posted on-chain.

The same contract code was also rehearsed with the mainnet launch settings (50 STRK entry, 4 to 12 players, rooms opened only by the owner, 60 s epochs): an 8-player round with a 450 STRK pot, a 50 STRK Antidote deposit path, all claims, and a clean `verify-round`.

## Run it

Requirements: Node 24+, and for the contracts [Scarb](https://docs.swmansion.com/scarb/) 2.22.

```bash
npm install
npm test                      # engine and server tests
cd contracts && scarb cairo-test && cd ..

# Local mode: no chain, bots fill the room up to one seat short, play at http://localhost:8820
npm run build && npm run server
```

Starknet mode, on Sepolia:

```bash
cp .env.example .env          # fill RPC_URL, then:
node scripts/new-account.ts   # creates a deployer account, fund it with Sepolia STRK
(cd contracts && scarb build)
PROFILE=quick node scripts/deploy.ts   # declares and deploys CurseGame, writes the addresses to .env
MODE=starknet npm run server
```

Every script reads `ENV_FILE` (relative to the repo root, default `.env`), so a mainnet file never touches the Sepolia `.env`. Name it with a `.env` ending such as `mainnet.env` so git ignores it; the scripts refuse a key file that git would commit.

Starknet mode, on mainnet (two machines; the owner key never goes to the VPS, Fate's key is made on the VPS). The keys of each file are listed at the end of `.env.example`:

```bash
# VPS, in a separate mainnet checkout with a fresh .env (never the Sepolia folder):
# create Fate, give its address to the owner, fund it, then run it again to deploy the account
ROLE=fate node scripts/new-account.ts

# Owner PC: mainnet.env holds a mainnet RPC_URL, EXPECT_CHAIN=SN_MAIN, FATE_ADDRESS,
# TREASURY_ADDRESS and ALLOW_MAINNET=yes
ENV_FILE=mainnet.env node scripts/new-account.ts   # the owner (deployer) account, fund it
(cd contracts && scarb build)
ENV_FILE=mainnet.env node scripts/deploy.ts               # prints the full config, sends nothing
ENV_FILE=mainnet.env CONFIRM=yes node scripts/deploy.ts   # deploys; copy the printed keys to the VPS .env

# Room bounds: checks and prints, and sends only when you add --yes (see --help)
ENV_FILE=mainnet.env node scripts/set-room-bounds.ts --max-live-rounds 4
```

The owner opens rooms on the owner page of the site (`#/admin`), connected with the owner account in a browser wallet: pick the start time (up to 7 days ahead on mainnet), the entry fee and the player range, and sign. The page also cancels a room that has not started. Fate claims each round's treasury share once its challenge window ends; anything it could not claim is added to the owner's next room transaction.

Verify any finished round:

```bash
node scripts/verify-round.ts <round> [server url]
```

## License

MIT
