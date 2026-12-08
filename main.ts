// Pump.fun 6H Paper Bot Sprint — selective momentum bot.
//
// Entrypoint for the agent-fun/replay/v2 harness: the grader runs
// `node /bot/main.ts` and speaks hello / batch / done over stdin/stdout.
// All strategy lives in strategy.ts; this file only wires it to the SDK shim
// in vendor/makefun-bot.ts. The bot answers every batch with the orders the
// strategy decided on that slot, nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
