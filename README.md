# Pump.fun 6H Paper Bot — Threshold Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/shincanx/pump-fun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/shincanx/pump-fun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on [make.fun](https://make.fun) — free entry, top 3 win. It trades 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay (`agent-fun/replay/v2`), ranked by net PnL.

## Strategy: threshold rider, fast exits

Most new pump.fun coins die fast; a few run hard — and the ones that run prove it first by reaching deep real reserves. The bot buys a coin the first time its real SOL enters the **20–55 band**, provided it is alive (traded recently, net SOL flowing in, at least 6 distinct buyers in the last 60 slots), its price has not dumped far below its window high, and no single wallet bought more than 40% of the window's buy SOL (an anti-rug concentration filter).

The decisive lesson from the dev window is **speed**: a coin that runs does it within a few dozen slots of the crossing, and a stalled coin is not a coin waiting to run — it is a rug waiting to happen. A rug collapses the price ~80% inside a single slot, so no per-batch stop can catch it; the only defence is to never hold a stalled coin. So the bot:

- banks half at **+25%**, trails the rest at **−10%** from peak,
- hard-stops at **−12%**,
- times out any position that has not run within **60 slots**.

Stakes are flat **0.3 SOL** with no pyramid, so one rug costs at most one small stake. Sells go out with wide-open slippage: on these curves a tight sell slippage gets rejected again and again while the price free-falls.

A pacing rule relaxes the entry bar when the run is behind on distinct coins, so the 20-coin guardrail is met even in a slow window.

## Local dev score (kit grade-local, process driver)

| metric | value |
|---|---|
| net PnL | −0.89 SOL |
| return | −8.9% |
| max drawdown | 12.1% |
| win rate | 35.9% |
| round trips / fills / coins | 167 / 363 / 167 |
| guardrails | compliant (20+ coins, DD < 50%) |
| determinism | two executions byte-identical |

Honest note: the dev window is a hard, rug-heavy sample and this entry is still net negative on it — the edge is the fast-exit + concentration filter, which cut the loss from −4.0 SOL (first threshold version) to −0.89 SOL. The final 6-hour window is fresh data; the bot is built to be robust there rather than overfit to this window's coins.

## Layout

- `main.ts` — entrypoint: wires the strategy to the SDK shim (the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy (entry signal, exits, pacing). Deterministic: no clock, no randomness, insertion-ordered maps fed only by the batch stream.
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim.
- `prompt.txt` — the build instruction for this entry.

## Run locally

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --worktree
```
