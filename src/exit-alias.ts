// `/exit` — alias for pi's built-in `/quit`.
//
// pi hard-codes `/quit` (dist/core/slash-commands.js) and has no command-alias
// setting, so an extension command is the supported way to add one.
// `ctx.shutdown()` is the same graceful path `/quit` takes: it is deferred until
// the agent is idle and emits `session_shutdown` to every extension first, which
// is what makes the bridge's `session-end` hook still fire.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerExitAlias(pi: ExtensionAPI): void {
  pi.registerCommand("exit", {
    description: "Quit Pi (alias for /quit)",
    handler: async (_args, ctx) => {
      ctx.shutdown();
    },
  });
}
