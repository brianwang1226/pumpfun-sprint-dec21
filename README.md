# Ember-chaser — pump.fun paper sprint, Dec 21

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/brianwang1226/pumpfun-sprint-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/brianwang1226/pumpfun-sprint-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Competition: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a

## What it does

The bot watches each coin's recent trade tape. When a 90-slot window
shows at least eight distinct buyers, at least 2.2 SOL of buy inflow,
a sell share no higher than thirty percent, and a curve price up at
least eight percent without stretching past 1.9 times its opening
price, it takes a small paper position. Real reserve must sit between
3 and 65 SOL, and a creator sale puts the coin in cooldown.

## How it leaves

One shot per coin, at most five open positions. A winning bag may be
pyramided once toward a 0.3 SOL cost ceiling. Exits are mechanical:
take profit at +18 percent, a trailing stop armed at +8 percent with
five points of give-back, a hard stop at -8 percent, and a time stop
after 360 slots. Late in the window the entry gate loosens a little
so idle paper cash still gets chances to work.

Self-contained `main.ts`, stdin/stdout only, no network, deterministic.
