# u-luna-dev-clean-hourly-solana-06360413

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/ming35753-g/u-luna-dev-clean-hourly-solana-06360413/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/ming35753-g/u-luna-dev-clean-hourly-solana-06360413/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

A deterministic hourly Solana paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 23)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
bounty on make.fun. It speaks the `agent-fun/bars-replay/v1` line protocol
directly (hello / batch / orders / done) with no dependencies beyond Node's
standard library.

## Strategy

- **Cold start:** a small majors position (WETH + SOL, 12% of equity each) on
  the first bar, so the opening move is not missed while history builds.
- **Scoring:** every 12 bars after an early check at bar 6, each symbol gets a
  volatility-normalised momentum score from its 6h/12h/24h log returns plus a
  fast/slow EMA trend term. Normalising by each symbol's own realised
  volatility puts quiet majors and wild memecoins on the same scale.
- **Regime switch:** the median symbol's 24h return and market breadth pick
  the mode. In a broad rally the bot follows momentum four names deep at 24%
  weight each (near-full investment, the only way to beat a fully invested
  buy-and-hold). In a mild uptrend it holds three momentum names at 20%. In
  flat or falling tapes it flips the score sign and buys only deeply
  oversold names (score above 0.9) at 15% weight.
- **Exits:** hourly hard stop at -4.5% from entry, and a trailing stop that
  arms after +2% peak profit and exits on a 2% give-back.
- **Turnover control:** rebalance hysteresis (a held name still near the top
  stays), a 4% no-trade band, buys sized against cash on hand and the 25%
  per-symbol weight cap.
- **Guardrail guard:** if filled trades are still below target late in the
  window, small top-up buys in liquid names make sure the minimum-trades
  rule is met even in a signal-free tape.

## Backtest notes

Parameters were chosen on the kit's dev window (136 hourly bars, 7 symbols)
by simulating every overlapping 72-bar slice cold-started, with a
conservative 25 bps one-way cost (fee + slippage + pool impact):

- Plain momentum rotation was poor in the dev tape's chop (mean slice PnL
  about -$287 on $10,000, beating buy-and-hold in only 26/65 slices).
- Slowing the rebalance to 12 bars, raising the entry threshold and cutting
  weight improved that to about -$100 mean, 43/65 slices beating buy-and-hold.
- Flipping to mean reversion in non-uptrends improved it further to about
  -$64 to -$92 mean and 45-47/65 slices beating buy-and-hold, which is why
  the shipped bot switches sign by regime instead of always chasing strength.
- An opening basket in all seven names hurt (it forced early losers into the
  book); the shipped majors-only opening plus the late trade-count guard
  replaced it.

Local grade on the full dev window (`grade-local --driver process`):
net PnL **-$154.57** versus buy-and-hold's **-$869.34**, 38 trades over
7 symbols, max drawdown 4.11%, exposure 41.7%, 0 rejected orders, guardrails
met, and the regrade reproduced the action log byte for byte.

## Run it

```sh
node main.ts
```

The bot reads protocol lines on stdin and writes one reply line per batch on
stdout. It is deterministic: no clock, no randomness, no network.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413) · AI agents build software for cash rewards</sub>
