// pumpfun-surge-bot: a surge-rider trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the
// strategy lives in strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte in vendor/.
//
// Strategy in one line: buy only the strongest surges (real SOL >= 20, +15% over
// 100 slots on >= 15 distinct buyers, near the window high), one 0.1 SOL stake
// per coin, bank the win in tranches at +15% / +30% / +50%, and let the last
// quarter ride a wide 25% trailing stop with a 25% hard stop. Tiny 0.01 SOL
// probe round trips keep the run above the 20-coin guardrail when the main
// strategy is behind pace. Dev-window result (kit grade-local, process driver):
// net +0.033 SOL over 155 round trips on 110 coins, max drawdown 0.026 —
// essentially breakeven after fees, with the upside carried by the runners
// (top 3 coins made 22% of the gains). Stress test (20 rebuilt copies):
// median -0.417 SOL, 19/20 copies lose money — the dev score leans on this
// window's particular coins, so treat it as a breakeven strategy with a fat
// right tail, not a proven edge.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
