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
