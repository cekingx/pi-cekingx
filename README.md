# pi-cekingx

A pi extension that runs the AMem governance hook (`amem-hook.py`, the hook Claude Code uses) on pi's agent events.

| pi event | hook `--mode` |
|---|---|
| `session_start` | `session-start` |
| `before_agent_start` | `prompt-submit` |
| `tool_call` | `pre-gate`, `pre-edit`, `pre-bash` |
| `tool_result` | `post-*` (same matchers as Claude Code), `post-failure` on error |
| `agent_before_settle` | `stop` |
| `session_before_compact` | `pre-compact` |
| `model_select` | `post-model-switch` |
| `session_shutdown` | `session-end` |

The hook's context reaches the model as a hidden `amem` message or as a note appended to a tool's result. A `deny` blocks the tool call, and `systemMessage` shows up as a notification.

## Commands

| Command | Effect |
|---|---|
| `/exit` | Alias for pi's built-in `/quit` (`ctx.shutdown()`) |

## Install

```bash
pi install /path/to/pi-cekingx
```

To try it for a single run: `pi -e ./src/index.ts`.

Requirements: `python3`, plus the hook at `~/.claude/hooks/amem/amem-hook.py`. You can override the hook path with `AMEM_HOOK_PATH` and the interpreter with `AMEM_HOOK_PYTHON`. For gate tool calls to reach the hook, set `"exposure": "direct"` on the `amem` server in `~/.pi/agent/mcp.json`.

The hook accepts `--client claude|codex|pi`, and this bridge identifies itself as `codex` (agent kind `codex`, client kind `codex`) because the installed dispatcher has no `pi` wire kind: posing as `claude` filed pi sessions under Claude Code's identity. A native `pi` kind needs `WIRE_KINDS["pi"] = ("pi", "pi")` plus `pi` in the hook's `--client` choices, which the hook's installer owns.
