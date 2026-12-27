import { z } from "zod";

// The live checklist shown while Claude works: LiveLog (live.ts) folds stream-json events into one bounded
// snapshot, which thread.ts renders into the thread's working message. It holds tool names, short argument
// summaries, counts, assistant text, and todos: never tool results.
export const LIVE_FILE = "/workspace/task/live.json";
export const LIVE_LIMITS = { lines: 40, text: 300, args: 120, outcome: 40, todos: 30, todo: 200 } as const;
export const LIVE_POLL_MS = 3000;
export const MIN_UPDATE_MS = 2500;
const REFRESH_MS = 10_000;
const SHOWN_LINES = 12;
export const MARKDOWN_LIMIT = 11_000; // Slack allows 12,000 across a message's markdown blocks.

const todo = z.object({ content: z.string().max(LIVE_LIMITS.todo), status: z.enum(["pending", "in_progress", "completed"]), activeForm: z.string().max(LIVE_LIMITS.todo).optional() });
export const liveSnapshot = z.object({
  tools: z.number().int().min(0).max(1_000_000),
  lines: z.array(z.object({ tool: z.string().max(100).optional(), text: z.string().max(LIVE_LIMITS.text), outcome: z.string().max(LIVE_LIMITS.outcome).optional() })).max(LIVE_LIMITS.lines),
  todos: z.array(todo).max(LIVE_LIMITS.todos),
  status: z.string().max(100).optional(),
});
export type LiveSnapshot = z.infer<typeof liveSnapshot>;
export type LiveLine = LiveSnapshot["lines"][number];
export type LiveTodo = z.infer<typeof todo>;

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
export function parseLive(raw: string | undefined): LiveSnapshot | undefined {
  if (!raw || raw.length > 64_000) return;
  try { const parsed = liveSnapshot.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : undefined; } catch { return; }
}

// The runner is model-influenced. Rich text renders literally, but never let it spell a mention or link.
function literal(text: string): string { return text.replace(/<(?=[@!#])/g, "‹"); }
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
type Style = { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean };
const t = (text: string, style?: Style) => ({ type: "text", text: literal(text), ...(style ? { style } : {}) });

export interface WorkingView { text: string; blocks: unknown[]; key: string }

// Claude Code's terminal: ⏺ steps with ⎿ outcomes, a ✻ status line, then the todo checklist.
export function workingView(snapshot: LiveSnapshot, options: { elapsedMs: number; paused: boolean }): WorkingView {
  const steps: unknown[] = [];
  const hidden = snapshot.lines.length - SHOWN_LINES;
  if (hidden > 0) steps.push(t(`… ${plural(hidden, "earlier step")}\n`, { italic: true }));
  for (const line of snapshot.lines.slice(-SHOWN_LINES)) {
    steps.push(t("⏺ "));
    if (line.tool) steps.push(t(line.tool, { bold: true }), t(`(${line.text})`));
    else steps.push(t(line.text));
    steps.push(t("\n"));
    if (line.outcome) steps.push(t("  ⎿  "), t(line.outcome, { italic: true }), t("\n"));
  }
  const current = snapshot.todos.find(item => item.status === "in_progress");
  const status = options.paused ? "Waiting for approval" : current?.activeForm || current?.content || snapshot.status || "Working";
  const statusLine = (elapsed: string) => `${options.paused ? "⏸" : "✻"} ${status}… (${elapsed} · ${plural(snapshot.tools, "tool call")})`;
  const sections: unknown[] = [];
  if (steps.length) sections.push({ type: "rich_text_section", elements: steps });
  sections.push({ type: "rich_text_section", elements: [t(statusLine(duration(options.elapsedMs)), { bold: true })] });
  if (snapshot.todos.length) sections.push({ type: "rich_text_section", elements: snapshot.todos.flatMap(item =>
    item.status === "completed" ? [t("  ☑ "), t(item.content, { strike: true }), t("\n")]
      : item.status === "in_progress" ? [t("  ◐ "), t(item.content, { bold: true }), t("\n")]
        : [t(`  ☐ ${item.content}\n`)]) });
  // Elapsed time alone should not force an update every poll.
  const key = JSON.stringify([snapshot, options.paused]);
  return { text: "AGI Bot is working…", blocks: [{ type: "rich_text", elements: sections }], key };
}

export function summaryView(tools: number, elapsedMs: number, todos?: { done: number; total: number }): { text: string; blocks: unknown[] } {
  const text = `⏺ ${plural(tools, "tool call")} · ${duration(elapsedMs)}${todos?.total ? ` · ${todos.done}/${todos.total} tasks` : ""}`;
  return { text, blocks: [{ type: "context", elements: [{ type: "plain_text", text, emoji: false }] }] };
}

export interface LiveRecord { runId: string; ts?: string; off?: boolean; key?: string; at?: number; backoffUntil?: number; tools?: number; done?: number; total?: number }
// Slack's chat.update is rate limited per channel: wait between edits, and only edit for new content or a stale timer.
export function updateDue(live: LiveRecord, key: string, now: number): boolean {
  if (live.off || now < (live.backoffUntil ?? 0) || now - (live.at ?? 0) < MIN_UPDATE_MS) return false;
  return key !== live.key || now - (live.at ?? 0) >= REFRESH_MS;
}

// Split at line boundaries to fit Slack's markdown block limit, reopening any code fence across chunks.
export function markdownChunks(text: string, limit = MARKDOWN_LIMIT): string[] {
  const chunks: string[] = [];
  let current = ""; let fence: string | undefined;
  const lines = text.split("\n").flatMap(line => line.length > limit - 10 ? line.match(new RegExp(`[^]{1,${limit - 10}}`, "g"))! : [line]);
  for (const line of lines) {
    const close = fence ? "\n```" : "";
    if (current && current.length + line.length + 1 + close.length > limit) {
      chunks.push(current + close);
      current = fence ?? "";
    }
    current = current ? `${current}\n${line}` : line;
    if (/^\s*```/.test(line)) fence = fence ? undefined : line.trim();
  }
  if (current || !chunks.length) chunks.push(current);
  return chunks;
}
