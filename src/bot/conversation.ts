// Thread conversation controls: commands, Stop, and messages sent while a run is active.

export const MODELS = { opus: "claude-opus-5-6", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" } as const;
export type ModelAlias = keyof typeof MODELS;
export type Command = { name: "clear" } | { name: "stop" } | { name: "help" } | { name: "model"; model?: ModelAlias }
  | { name: "deploy"; arg?: string } | { name: "rollback" } | { name: "schedules" } | { name: "unschedule"; id?: number }
  | { name: "agent"; agent: "claude" | "codex" | "antigravity"; prompt?: string };

export const INTERRUPTED = "Interrupted · what should Claude do instead? Reply in this thread to continue the session.";

export const HELP = [
  "*Thread commands* (mention me first, e.g. `@AGI Bot /clear`; Slack treats a message starting with `/` as its own command):",
  "• `/clear` or `new session`: forget this thread's session; the next message starts fresh (channel memory is kept)",
  "• `/model opus|sonnet|haiku`: choose the model for this thread",
  "• `/codex` or `/agy` (allowed people only), optionally followed by a message: switch this thread to Codex or Antigravity, on the VM's shared login (Codex without prompts; Antigravity's permission prompts come as buttons); `/claude` switches back",
  "• `/stop`: interrupt the current run (same as the Stop button)",
  "• `/schedules`: list this channel's scheduled tasks (ask me to schedule something and I'll propose it for your approval); `/unschedule <number>` cancels one of yours",
  "• `/help`: show this list",
  "• `/deploy` (deployers only): deploy the latest `main`; `/deploy <commit>` or `/deploy 2026-11-20` / `/deploy 2026-11-20 14:30` (UK time) for an older one; `/deploy cancel` stops a deploy that is waiting for running tasks",
  "• `/rollback` (deployers only): go back to the version that was running before the last deploy",
  "Replies in a thread you started with me continue the session without a mention. Messages sent while I'm working are added to the current run.",
].join("\n");

// Recognised only when the whole message (after removing the bot mention) is a command.
export function parseCommand(text: string): Command | undefined {
  // `/codex fix the tests` keeps the message as typed (case and line breaks).
  const agent = /^\/(codex|agy|antigravity|claude)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (agent) {
    const name = agent[1].toLowerCase();
    return { name: "agent", agent: name === "agy" ? "antigravity" : name as "claude" | "codex" | "antigravity", ...(agent[2]?.trim() ? { prompt: agent[2].trim() } : {}) };
  }
  const t = text.trim().replace(/\s+/g, " ").toLowerCase();
  if (t === "/clear" || t === "new session") return { name: "clear" };
  if (t === "/stop") return { name: "stop" };
  if (t === "/help") return { name: "help" };
  if (t === "/rollback") return { name: "rollback" };
  if (t === "/schedules") return { name: "schedules" };
  const unschedule = /^\/unschedule(?: #?(\d+))?$/.exec(t);
  if (unschedule) return { name: "unschedule", ...(unschedule[1] ? { id: Number(unschedule[1]) } : {}) };
  const deploy = /^\/deploy(?: (.+))?$/.exec(t);
  if (deploy) return { name: "deploy", arg: deploy[1] };
  const model = /^\/model(?: (\S+))?$/.exec(t);
  if (model) return { name: "model", model: model[1] && Object.hasOwn(MODELS, model[1]) ? model[1] as ModelAlias : undefined };
}

// Stop button for a message the bot owns in the thread. `token` is the active run's stopToken (a UUID).
export function stopBlocks(token: string, text = "Working… reply here to add to this request."): unknown[] {
  return [
    { type: "context", elements: [{ type: "plain_text", text, emoji: false }] },
    { type: "actions", elements: [{ type: "button", action_id: "agi_stop", text: { type: "plain_text", text: "Stop" }, value: token }] },
  ];
}
