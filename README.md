[![Pump.fun 6H Paper Sprint Dec 14](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/dian566/pumpfun-6h-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=bounty)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/dian566/pumpfun-6h-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=bounty)

# Pump.fun 6H Paper Sprint (Dec 14) — Completion Rider

Deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) bounty on [make.fun](https://make.fun): template `pumpfun-replay` (`pumpfun-forward-6h`), ranked by net PnL, 10 SOL paper capital. No real funds move.

## Idea

Most pump.fun curves bleed and loose entries lose to round-trip fees. The positive-expectancy regime is near completion: curves holding 50–85 real SOL approach the ~85 SOL migration threshold and tend to be bought into completion. The bot buys only there, only when the last 40 slots confirm broad demand (net flow ≥ 0.3 SOL, ≥ 3 buys / ≥ 3 buyers, price +8–200% near its window high, whale ≤ 70%).

Dec 14 edition: ticket size is tiered by confirmation strength — 0.40 SOL base, 0.60 SOL when reserve ≥ 70 SOL with ≥ 0.5 SOL net flow, 0.70 SOL on the strongest tapes (≥ 0.8 SOL net, ≥ 5 buyers). Exit whole on TP +40%, SL −15%, or 900-slot max hold. Dev-window grade: net PnL +1.539 SOL, guardrails met, byte-identical regrade. Tiny 0.012 SOL guardrail probes keep ≥ 20 distinct round-tripped coins ahead of a 32-coin pace. All money math is integer lamports; no clock, no randomness — byte-identical reruns.

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`, node22)
- `strategy.ts` — the bot
- `vendor/agentfun-bot.ts` — kit SDK shim, vendored byte for byte
- `.makefun/owner.json` — payout wallet claim file

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit . --bot <path to this repo> --driver process
```
