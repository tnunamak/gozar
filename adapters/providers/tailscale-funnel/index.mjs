// tailscale-funnel: one adapter, wrapped over its existing recipe definition, with a durable facet built from the shared
// Tailscale serve code. See ../../../packages/gozar-node/adapter-runtime.mjs.
import { recipeAdapter } from '../../../packages/gozar-node/adapter-runtime.mjs';
import { tailscaleDurable } from '../_shared/tailscale-serve.mjs';

import { tailscaleSetup } from '../tailscale-private/setup.mjs';

/**
 * Did somebody close a temporary address by hand? `tailscale serve reset`, `tailscale funnel reset` and Ctrl-C end its program with
 * exit code 0 while Tailscale goes on. A Tailscale that stops also gives 0, but then it doesn't answer, or it needs seconds until it
 * says that it is connected again: two looks tell the difference. A crash gives another code, a signal none.
 * The private way has no such question: a private address comes back by itself.
 */
const LOOKS_AFTER_MS = [300, 1_700];
const endedByHand = wrapped => async (ctx, { exitCode }) => {
  if (exitCode !== 0) return false;
  for (const ms of LOOKS_AFTER_MS) {
    await new Promise(resolve => setTimeout(resolve, ms));
    if ((await ctx.probe(wrapped.recipes.detect))?.ok !== true) return false;
  }
  return true;
};

export default recipeAdapter({
  definition: new URL('./definition.json', import.meta.url),
  extend: ({ base, definition, wrapped }) => ({ durable: tailscaleDurable(wrapped), endedByHand: endedByHand(wrapped), ...tailscaleSetup(definition, wrapped, base) }),
});
