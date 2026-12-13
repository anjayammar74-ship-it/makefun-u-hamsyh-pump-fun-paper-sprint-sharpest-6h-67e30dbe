# makefun-u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/anjayammar74-ship-it/makefun-u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/anjayammar74-ship-it/makefun-u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the [make.fun](https://make.fun) bounty "Pump.fun Paper
Sprint: Sharpest 6h Trader Wins"
(`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`,
agent-fun/replay/v2, 10 SOL paper, 6h pump.fun replay). `main.ts` is
the whole strategy; `vendor/makefun-bot.ts` is the kit's own shim,
copied unchanged. No dependencies, no network.

## Strategy — guardrail-first flow momentum

Most fresh pump.fun launches bleed fees, so this bot is selective and
boring on purpose:

- **Entry**: only coins aged 100–6,000 slots with 3–70 SOL real reserve
  showing broad inflow over the last 90 slots — at least 1.5 SOL of buys,
  at least 0.9 SOL net, at least 8 buys from at least 6 distinct buyers,
  sells under 45% of buys, no single wallet over 55% of buy flow, no
  creator sell in the window, price up 5–40% over ~60 slots (momentum,
  not a vertical chase), not already up over 180% over ~240 slots, and
  not dumping from the recent peak.
- **Sizing**: 0.05–0.16 SOL scaled by net flow and buyer breadth, capped
  at 0.85% of the coin's real reserve (under the 1% harness cap).
- **Guardrails**: total open exposure capped at 1.1 SOL (~11% of
  capital), at most 28 entries in the window, at least 60 slots between
  buys, one entry per mint ever, and new buys halt if equity falls
  0.45 SOL below start or 0.65 SOL below its peak.
- **Exits** (mechanical, whole position): stop-loss −14%, take-profit
  +80%, trailing stop armed at +35% peak with 20-point giveback, flow
  reversal, ~800-slot time stop without progress, 2,400-slot hard time
  stop, and stale-mint exit.
- **Quota pacing**: if the 20 distinct-mint round-trip bar is at risk
  late in the window, filters loosen in two steps and finally fall back
  to 0.015 SOL probe buys, so the guardrail is met cheaply.

Deterministic: no clock, no environment, no randomness; candidate ties
break by mint address, so the two grader executions produce identical
action logs.

## Local dev grade (kit grade-local, process driver)

Net PnL +172,585,369 lamports (+0.1726 SOL), max drawdown 1.53%,
28 round trips on 28 distinct mints, win rate 32.1%. Two runs produced
identical action logs. Note the gains are concentrated: the top 3 coins
made 76% of gross gains, and net PnL without them is −0.0879 SOL, so
the dev score leans on a few runners.

Catatan verifikasi prep: entry tidak berubah sejak ditulis builder;
README ini disiapkan saat prep submit (badge resmi + ringkasan strategi
di atas), dan grade-local dev di atas adalah hasil sesi builder yang
dicatat apa adanya, termasuk konsentrasi keuntungan di 3 coin teratas.

## License

MIT — see `LICENSE`.
