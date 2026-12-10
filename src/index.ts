// pi ↔ AMem bridge.
//
// Runs the same governance hook Claude Code uses (`amem-hook.py`) from pi's
// extension events. Each event builds a Claude-shaped hook payload, pipes it to
// the hook on stdin, and maps the hook's reply back onto pi:
//
//   hookSpecificOutput.additionalContext  → model context
//   hookSpecificOutput.permissionDecision → block the tool call
//   decision: "block" (Stop)              → one continuation turn
//   systemMessage                         → UI notification
//
// The hook accepts `--client claude|codex|pi`; pi identifies as `codex` because
// the installed dispatcher has no `pi` wire kind (see fso-amem WIRE_KINDS).
// Every failure is swallowed: like the hook itself, the bridge fails open.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerExitAlias } from "./exit-alias.js";

const HOOK =
  process.env.AMEM_HOOK_PATH ?? `${homedir()}/.claude/hooks/amem/amem-hook.py`;
const PYTHON = process.env.AMEM_HOOK_PYTHON ?? "python3";
const CLIENT = "codex";
const TIMEOUT_MS = 5_000;
const SESSION_START_TIMEOUT_MS = 30_000;

// pi built-in tool name → the Claude Code name the hook's matchers expect.
const TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  grep: "Grep",
  find: "Glob",
  ls: "LS",
};

// PostToolUse matchers, copied from the Claude Code wiring in ~/.claude/settings.json.
const POST_MATCHERS: Array<[RegExp, string]> = [
  [/^(Edit|Write|MultiEdit|NotebookEdit)$/, "post-edit"],
  [/^Bash$/, "post-bash"],
  [/^.*$/, "post-outcome"],
  [/^(.*__)?(?:bootstrap|work_begin|work_switch|work_close|work_show|work_list|agent_identity)$/, "post-bootstrap"],
  [/^(.*__)?recall(_batch)?$/, "post-recall"],
  [/^(.*__)?preflight(_batch)?$/, "post-preflight"],
  [/^(.*__)?checkpoint$/, "post-checkpoint"],
  [
    /^(.*__)?(?:absorb|bulk_transform_records|challenge|checkpoint|compress|curate|export|graph_manifest_put|handoff|move_records|project_transfer_owner|reconcile_mark|reconcile_start|redact|rehome_project|review|submit|supersede_snapshot|verify)(_batch)?$/,
    "post-write",
  ],
];

interface HookReply {
  hookSpecificOutput?: {
    additionalContext?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
  systemMessage?: string;
  decision?: string;
  reason?: string;
}

function runHook(mode: string, payload: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<HookReply> {
  return new Promise((done) => {
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        done(out.trim() ? (JSON.parse(out) as HookReply) : {});
      } catch {
        done({});
      }
    };
    try {
      const child = spawn(PYTHON, [HOOK, "--mode", mode, "--client", CLIENT], {
        stdio: ["pipe", "pipe", "ignore"],
        timeout: timeoutMs,
      });
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", finish);
      child.on("close", finish);
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload));
    } catch {
      finish();
    }
  });
}

const contextOf = (r: HookReply) => r.hookSpecificOutput?.additionalContext?.trim() ?? "";

function claudeTool(name: string): string {
  return TOOL_NAMES[name] ?? name;
}

// Claude-shaped tool input: the hook reads an absolute `file_path` and `command`.
function claudeInput(input: unknown, cwd: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...((input as Record<string, unknown>) ?? {}) };
  const p = out.path ?? out.file_path;
  if (typeof p === "string" && p) out.file_path = isAbsolute(p) ? p : resolve(cwd, p);
  return out;
}

export default function (pi: ExtensionAPI) {
  registerExitAlias(pi);

  // Context the hook returned outside a turn, delivered on the next one.
  const pending: string[] = [];
  // Pre-tool warnings, appended to that call's result.
  const preNotes = new Map<string, string[]>();
  let stopContinued = false;

  const base = (ctx: any, event: string): Record<string, unknown> => ({
    hook_event_name: event,
    session_id: ctx.sessionManager?.getSessionId?.() ?? "default",
    transcript_path: ctx.sessionManager?.getSessionFile?.() ?? "",
    cwd: ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? process.cwd(),
    ...(ctx.model ? { model: ctx.model.id } : {}),
  });

  const notify = (ctx: any, r: HookReply) => {
    if (r.systemMessage) ctx.ui?.notify?.(`amem: ${r.systemMessage}`, "info");
  };

  pi.on("session_start", async (event: any, ctx: any) => {
    const r = await runHook(
      "session-start",
      { ...base(ctx, "SessionStart"), source: event.reason === "resume" ? "resume" : "startup" },
      SESSION_START_TIMEOUT_MS,
    );
    notify(ctx, r);
    const c = contextOf(r);
    if (c) pending.push(c);
  });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    stopContinued = false;
    const notes = pending.splice(0);
    if (event.messageType === "user" && typeof event.prompt === "string") {
      const r = await runHook("prompt-submit", { ...base(ctx, "UserPromptSubmit"), prompt: event.prompt });
      notify(ctx, r);
      const c = contextOf(r);
      if (c) notes.push(c);
    }
    if (!notes.length) return;
    return { message: { customType: "amem", content: notes.join("\n\n"), display: false } };
  });

  pi.on("tool_call", async (event: any, ctx: any) => {
    const tool = claudeTool(event.toolName);
    const payload = {
      ...base(ctx, "PreToolUse"),
      tool_name: tool,
      tool_input: claudeInput(event.input, ctx.cwd ?? process.cwd()),
      tool_use_id: event.toolCallId,
    };
    const modes = ["pre-gate"];
    if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) modes.push("pre-edit");
    if (tool === "Bash") modes.push("pre-bash");

    const notes: string[] = [];
    for (const mode of modes) {
      const r = await runHook(mode, payload);
      notify(ctx, r);
      const h = r.hookSpecificOutput;
      if (h?.permissionDecision === "deny") {
        return { block: true, reason: h.permissionDecisionReason ?? `amem ${mode} denied this call` };
      }
      const c = contextOf(r);
      if (c) notes.push(c);
    }
    if (notes.length) preNotes.set(event.toolCallId, notes);
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    const tool = claudeTool(event.toolName);
    const payload = {
      ...base(ctx, event.isError ? "PostToolUseFailure" : "PostToolUse"),
      tool_name: tool,
      tool_input: claudeInput(event.input, ctx.cwd ?? process.cwd()),
      tool_use_id: event.toolCallId,
      tool_response: {
        content: event.content,
        structuredContent: event.structuredContent,
        isError: !!event.isError,
      },
      ...(event.isError ? { error: textOf(event.content) } : {}),
    };
    const modes = event.isError
      ? ["post-failure"]
      : POST_MATCHERS.filter(([re]) => re.test(tool)).map(([, m]) => m);

    const notes = preNotes.get(event.toolCallId) ?? [];
    preNotes.delete(event.toolCallId);
    for (const mode of modes) {
      const r = await runHook(mode, payload);
      notify(ctx, r);
      const c = contextOf(r);
      if (c) notes.push(c);
    }
    if (!notes.length) return;
    return {
      content: [...(event.content ?? []), { type: "text", text: `<amem>\n${notes.join("\n\n")}\n</amem>` }],
      structuredContent: event.structuredContent,
    };
  });

  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    if (stopContinued) return;
    const r = await runHook("stop", { ...base(ctx, "Stop"), stop_hook_active: false });
    notify(ctx, r);
    if (r.decision !== "block" || !r.reason) return;
    stopContinued = true;
    return {
      entries: [
        ...(event.entries ?? []),
        { type: "custom_message", customType: "amem", content: r.reason, display: false },
      ],
      continue: true,
    };
  });

  pi.on("session_before_compact", async (event: any, ctx: any) => {
    const r = await runHook("pre-compact", {
      ...base(ctx, "PreCompact"),
      trigger: event.reason === "manual" ? "manual" : "auto",
    });
    notify(ctx, r);
  });

  pi.on("model_select", async (event: any, ctx: any) => {
    const m = event.model;
    const r = await runHook("post-model-switch", {
      ...base(ctx, "PostModelSwitch"),
      model: m ? `${m.provider}/${m.id}` : "",
    });
    notify(ctx, r);
    const c = contextOf(r);
    if (c) pending.push(c);
  });

  pi.on("session_shutdown", async (event: any, ctx: any) => {
    await runHook("session-end", { ...base(ctx, "SessionEnd"), reason: event.reason ?? "other" });
  });
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n")
    .slice(0, 4000);
}
