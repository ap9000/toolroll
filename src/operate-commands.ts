/**
 * The queue's verbs: every first word `toolroll` routes to operate.ts. Kept apart from operate.ts (the largest module
 * graph here) so the binary can route without loading it; operate.ts's command table is typed against this list, so a
 * verb can't be routed without a handler or handled without being routed.
 */
const OPERATE_COMMAND_NAMES = [
  "up", "evals",
  // Grok Bot credential management (`toolroll grok connect|disconnect|status`).
  "grok",
  // Only `lead token` reaches here; the central service's lead verbs answer first.
  "lead",
  // Only `release approve` reaches here: every other `release` form is release-cli.ts, routed before this set.
  "release",
  "plugin", "onboard", "status", "needs", "ready", "task", "read", "wait",
  // A person's own interactive agent threads (threads for everyday use, S8): list, show, end, remove, ship.
  "thread",
  "project", "ledger", "audit", "storage", "monitoring", "integrations", "check-progress", "spend", "budget", "retention", "notifications",
  "backup", "restore", "export", "policy", "review", "assignment", "knowledge", "canvas", "map", "memory", "flaky", "card",
  // Follow-through (follow-through-cli.ts): findings and saved provider failures.
  "finding", "captures",
  "models", "claim", "heartbeat", "worker", "reap", "enroll", "grants", "revoke", "runner", "approver", "coordinator", "mcp", "build", "tick",
  "cap", "gaps", "outbox", "peek", "brief", "decide", "incident", "serve", "watch", "daemon", "background", "stop", "open", "welcome",
  "password", "bridge", "publish", "reconcile", "run", "flows", "roadmap", "config", "chat", "proposals", "request", "mode", "chat-approval", "people",
  "tokens", "keys", "agents", "setup", "verify", "intake", "providers", "template", "webhook", "sync",
] as const;

export type OperateCommand = typeof OPERATE_COMMAND_NAMES[number];

export const OPERATE_COMMANDS: ReadonlySet<string> = new Set(OPERATE_COMMAND_NAMES);
