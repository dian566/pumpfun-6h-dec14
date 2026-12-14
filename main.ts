// Pump.fun 6H Paper Sprint (Dec 14): Completion Rider entrypoint.
// Grader runs `node /bot/main.ts` on node22. Strategy in strategy.ts;
// SDK shim is the kit's sdk/ts/makefun-bot.ts vendored under vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
