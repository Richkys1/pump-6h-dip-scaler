# Pump 6h Dip Scaler

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?ref=xmc7n7gx)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Richkys1/pump-6h-dip-scaler/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?ref=xmc7n7gx)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Richkys1/pump-6h-dip-scaler/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?ref=xmc7n7gx)

Buy-the-dip paper-trading bot for the Pump.fun 6h Paper Sprint on make.fun
(10 SOL paper capital, replay only — no real funds).

Strategy: wait for a fresh coin that proved demand (ran ≥3× launch on a ≥12 SOL
real reserve with ≥25 distinct buyers), dipped to 55–85% of its peak while
staying ≥1.6× launch, and is bouncing ≥6% off its trough. Scale in
aggressively — 0.15 → 0.24 → 0.38 SOL tranches, each add needs a further ~10%
drop plus a reclaim bounce — with tight 3% entry slippage so the bot never
chases a bounce that already left. Take half off at +18%, trail the rest by
9%, hard-stop at −11%, time-stop stale positions, and run small 0.02 SOL
filler dips so the 20-coin round-trip guardrail is met without hogging
position slots.

Entry for: https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?ref=xmc7n7gx
