# Tuning log

All numbers come from `node packages/sim/src/cli.ts` (bots: passive, panicky, streak, buyer, smartBuyer, hunter; every bot sleeps 8 hours a day and sets an absence order of 2).

## Problem found with the first draft (3 free passes, 1 epoch incubation)

* 85% of eliminated players had 0 passes left: everyone ran dry in the first hours.
* Passing made no difference: the bot that almost never passed won as often as the one that passed every time it was listed (20% vs 16%), and players died asleep exactly as often as they slept.
* Incubation wasted passes: holders are blind, so a pass made while the curse was still incubating was simply lost.

## Changes

| Setting | Draft | Now | Why |
|---|---|---|---|
| freePasses | 3 | 10 | passes must last a whole round |
| incubationEpochs | 1 | 0 | holders are blind, ping-pong targeting is impossible anyway; a curse still cannot move twice in one epoch |
| curseDivisor | 10 | 15 | fewer curses, longer rounds |
| fuseMinStart / fuseMaxStart | 60 to 120 min | 80 to 160 min | longer rounds |

## Result (120 rounds each)

| Players | Median length | Panicky win | Streak win | smartBuyer win (net STRK) | Buyer net |
|---|---|---|---|---|---|
| 50 | 35 h | 8% | 21% | 35% (+4) | -32 |
| 100 | 46 h | 3% | 20% | 45% (+14) | -37 |
| 200 | 58 h | 1% | 19% | 33% (+5) | -31 |

Reading the list well (streaks) beats panicking. Buying passes only helps when used on a strong signal, and even then the money spent roughly equals the extra payout, so spending is not a straight path to winning. Buying blindly loses a lot of money.

Round length grows with player count because curses scale with survivors. If a fixed length is wanted for every size, scale the fuse by player count.

## v2 shop and rooms (December 2026)

Prices are now basis points of each room's own entry fee, so every room has the same balance whatever its fee. `node packages/sim/src/balance.ts items 400 8 quick` with `SEATS=2` (two test seats per round, same seeds for every policy) gives, in units of the entry fee:

| Policy | Win | Payout | Spent | Net |
|---|---|---|---|---|
| base (normal play, free passes only) | 17.5% | 1.07 | 1.00 | +0.07 |
| never passes | 0.3% | 0.36 | 1.00 | -0.64 |
| buys all 5 passes when needed | 19.6% | 1.15 | 1.05 | +0.11 |
| lanterns on itself | 12.5% | 1.03 | 1.73 | -0.70 |
| two Charms | 15.9% | 1.24 | 1.85 | -0.61 |
| two Mirrors | 18.3% | 1.46 | 2.20 | -0.74 |
| Mirrors in Darkness only | 23.5% | 1.34 | 1.26 | +0.08 |
| wins the Antidote | 20.3% | 1.17 | 1.00 | +0.17 |

No item pays for itself when bought blindly. Items used at the right moment (Mirrors in Darkness, the Antidote) give an edge without making spending a straight path to winning. Passes rise linearly (0.2 to 0.6 times the fee) instead of doubling, so a sixth or seventh pass is no longer priced out of reach, and the 5-pass cap stops a whale from passing forever.

Other v2 numbers: Charm and Mirror last 3 epochs with a cap of 2 each, Lanterns are flat with a cap of 3, a wrong accusation burns the pass, and Darkness keeps at least 2 curses so the endgame cannot stall on one curse.
