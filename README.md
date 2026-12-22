# Clean Hourly Solana Paper Bot

[![Competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![Rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/indriyanipamungkasstock-boop/makefun-clean-hourly-solana-20261222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![Reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/indriyanipamungkasstock-boop/makefun-clean-hourly-solana-20261222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic hourly SOL/USDC paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 22)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
on [make.fun](https://make.fun). It trades the `solana-bars-1h` replay dataset
(`bars-forward-72h`) under the `agent-fun/bars-replay/v1` protocol. Paper money
only — no live trading, no network, no secrets.

## Strategy

Trend-filtered cross-sectional momentum rotation, long only:

- **Trend filter:** a symbol is an uptrend candidate when its close is above
  its 6-bar EMA, its 6-bar EMA is above its 12-bar EMA, and its trailing
  12-bar return is positive.
- **Rotation:** every 4 bars the bot targets the top 3 candidates by trailing
  12-bar return (exact integer comparison, ties keep universe order). In a
  broad downtrend (universe median 12-bar return below −2%) the target
  shrinks to a single strongest symbol, so most capital sits in cash instead
  of riding the drawdown buy-and-hold suffers.
- **Probe:** when no symbol is in an uptrend, the bot still holds the single
  strongest symbol by trailing return — relative strength still beats holding
  the whole universe, and it keeps the bot trading enough to clear the
  minimum-trades bar.
- **Risk control:** a held symbol is sold in full when its 12-bar return
  drops below −3% or its value falls under 94% of its cost (stop-loss).
  Buys split cash evenly, each capped at 25% of equity (the harness
  max-weight). Orders fill at the next bar's open.
- **Determinism:** no clock, environment, or randomness is read; the same bars
  always produce byte-identical action logs.

## Files

- `main.ts` — the whole bot: wire protocol plus strategy, self-contained
  (Node 22 runs it as-is, no dependencies to install).
- `README.md` — this file.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the account wallet.

## Local grading

From the downloaded kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Dev-window results (official `grade-local`, process driver)

| Bot | Net PnL | Trades | Max drawdown |
| --- | --- | --- | --- |
| This bot | −$490.29 | 43 | 5.48% |
| Buy-and-hold baseline | −$869.34 | 7 | 10.92% |
| Momentum baseline | −$268.23 | 19 | 5.66% |

On the two 72-bar sub-windows of the dev data the bot beat buy-and-hold by
+$398 and +$183 with 23 and 13 trades, staying well inside the 25% drawdown
cap. The final window (Dec 24–27) is scored on fresh bars, so these numbers
are a guide, not a promise.

## License

MIT — see [LICENSE](LICENSE).
