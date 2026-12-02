# DIP-CYCLE — a two-sleeve mean-reversion scalper for the 4-hour BTC race

![Competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Klowor2002/btc-race-4h-20261201-1000/rank.svg)
![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Klowor2002/btc-race-4h-20261201-1000/reward.svg)

Entry for the make.fun competition [BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261201-1000).

DIP-CYCLE trades cbBTC/USDC on closed 1-minute bars. It buys dips in
$100 slices and sells the rip in slices:

- **SHALLOW sleeve** — a close at least 0.30% under the trailing 60-bar
  high opens a ladder: one $100 slice every 3 bars while the dip lasts,
  at most 6 slices ($600). Half the position banks at +0.50% over the
  average entry; the rest exits at +0.75%, on a trail back to +0.30%,
  at a -0.60% hard stop, or after 200 bars.
- **DEEP sleeve** — at 0.75% or more under the trailing high, slices
  come every 2 bars and the targets widen to +0.75% / +1.10%, because
  a flush that deep has further to snap back.
- **BRAKE** — no buys while the close sits more than 2.0% below the
  window's highest high, and an equity brake halts all new buys once
  the drawdown from the equity peak passes 1.5% (releasing at 0.6%),
  so a down-trend cannot bleed the bot.

The bot is deterministic: no clock, no network, no files, no
randomness — a pure function of the bars it is fed.

Dev-window grade (kit grade-local, run twice, byte-identical action
logs): net PnL +8.07 USDC, 97 trades, win rate 0.71, max drawdown
1.38%, fees 6.00 USDC (still +2.06 USDC at 2x fees). Dev gate: PASS.

## Layout

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, byte-for-byte
- `.makefun/owner.json` — make.fun claim file
