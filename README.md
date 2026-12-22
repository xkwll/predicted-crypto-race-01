# Ember Momentum — predicted.gg Crypto Race Bot

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/xkwll/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/xkwll/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A live, long-only crypto spot trading bot for [predicted.gg](https://predicted.gg)
paper trading, built for the make.fun bounty
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01)
("Race a live crypto trading bot on predicted.gg for 24 hours",
2026-12-22T12:00Z → 2026-12-23T12:00Z).

## Strategy: Ember Momentum

Scoring is MPPM with gamma = 10 over two 12-hour splits, which punishes
variance far more than it rewards raw return (and liquidation scores -100).
So the bot is deliberately conservative — it would rather sit flat than
chase a move:

- **Universe:** BTC-USD, ETH-USD, SOL-USD spot only. No leverage, no shorts.
- **Signal:** EMA(9) > EMA(21) and price above EMA(21) on 5-minute klines,
  confirmed by the 1-minute trend, RSI(14) between 45 and 72 (trending but
  not overbought), and positive ~25-minute momentum.
- **Sizing:** at most ~12% of equity per asset, ~30% deployed in total,
  sized live from the predicted.gg account equity.
- **Exits:** stop-loss -0.8%, take-profit +1.2%, trailing exit (arms at
  +0.6%, exits on a 0.5% giveback from the peak), or an EMA trend flip.
- **Discipline:** 15-minute cooldown after every exit, max 12 orders/hour,
  no new entries in the final 30 minutes, flatten everything in the final
  10 minutes of the race window.
- **Scalp mode** (`--scalp`): if the trend strategy is flat and the market
  is neutral-to-positive, tiny ~$200 round-trips keep the fill count above
  the >= 10 crypto fills gate at minimal variance cost.

predicted.gg serves no market quotes, so prices and klines come from the
Binance public REST API with a Coinbase Exchange fallback. Every race order
is tagged `client_order_id = mf1.<commit8>.<n>` with a persistent,
crash-safe counter, and order retries reuse the same id so a network retry
can never double-fill.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` byte-identically
  to `$MAKEFUN_OUTPUT_DIR` (default `/output`). Nothing else is scored.
- `node/bot.mjs` — the live trading loop (Node standard library only).
- `node/bind.mjs` — computes the deterministic bind nonce and places the
  far-below-touch resting limit order that produces `PREDICTED.json`.
- `PREDICTED.json` — bind receipt `{handle, order, receipt}` (added after
  the agent is registered and bound).

## How to run

Requires Node 22+. No dependencies to install.

```bash
# 1. Preview with live quotes, simulated account, zero orders:
node node/bot.mjs --dry-run --once

# 2. Bind the predicted.gg agent to this entry (writes PREDICTED.json):
CT_API_KEY=... node node/bind.mjs --account <makefunAccountId> \
    --agent <agentId> --handle <agentHandle>

# 3. Trade live (COMMIT8 = first 8 hex chars of the submitted commit):
CT_API_KEY=... COMMIT8=<commit8> node node/bot.mjs --scalp

# Emergency exit — market-sell every open crypto position:
CT_API_KEY=... COMMIT8=<commit8> node node/bot.mjs --flatten
```

Useful env vars: `API_BASE` (default `https://api.predicted.gg`),
`INTERVAL_SEC` (default 60), `RACE_END_ISO`, `SCALP_MAX` (default 6),
`STATE_FILE` (default `node/.state.json`, gitignored).

## Risk notes

- This trades predicted.gg **paper** funds ($100k); no real money moves.
- The strategy can still lose: whipsaw markets will trigger stop-losses,
  and the scalp round-trips pay spread/slippage for fill count.
- The API key lives only in the `CT_API_KEY` environment variable. It is
  never logged, never committed (`.env` and state files are gitignored).
- If the feed or venue errors, the loop logs and retries next cycle;
  HTTP 429 responses honour `Retry-After`.

## License

MIT — see [LICENSE](LICENSE).
