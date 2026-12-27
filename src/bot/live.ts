import { rename, writeFile } from "node:fs/promises";
import { LIVE_FILE, LIVE_LIMITS, clip, type LiveLine, type LiveSnapshot, type LiveTodo } from "./transcript";
import type { Block, CliMessage } from "./cli";

const STATUSES = ["pending", "in_progress", "completed"];
const resultText = (block: Block) => typeof block.content === "string" ? block.content
  : Array.isArray(block.content) ? block.content.map((c: Block) => c.type === "text" ? c.text ?? "" : "").join("") : "";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function toolName(name: string): string { return name.replace(/^mcp__[a-z]+__/, ""); }

// Claude Code-style argument summary. Never includes file contents, PR bodies, or other long values.
export function argSummary(name: string, input: Record<string, unknown>): string {
  const short = (value: unknown) => typeof value === "string" ? value.replace(/^\/workspace\//, "") : "";
  const key = toolName(name);
  if (["Read", "Write", "Edit"].includes(key)) return clip(short(input.file_path), LIVE_LIMITS.args);
  if (key === "Glob" || key === "Grep") return clip(String(input.pattern ?? ""), LIVE_LIMITS.args);
  if (key === "github_read_file") {
    const start = Number(input.startLine ?? 1);
    return clip(`${input.path}:${start}-${start + Number(input.maxLines ?? 200) - 1}`, LIVE_LIMITS.args);
  }
  if (key === "github_create_pull_request")
    return clip(`${JSON.stringify(String(input.title ?? ""))}, ${plural(Array.isArray(input.changes) ? input.changes.length : 0, "file")}`, LIVE_LIMITS.args);
  const parts = Object.entries(input).slice(0, 4).map(([k, v]) =>
    `${k}: ${Array.isArray(v) ? `[${v.length}]` : v !== null && typeof v === "object" ? "{…}" : clip(JSON.stringify(v) ?? "", 60)}`);
  return clip(parts.join(", "), LIVE_LIMITS.args);
}

// A count or "error" only: tool results can hold private data and must not leave the sandbox.
export function outcome(name: string, block: Block): string {
  if (block.is_error) return "error";
  const text = resultText(block);
  const key = toolName(name);
  if (key === "Read") return plural(text ? text.split("\n").length : 0, "line");
  if (!name.startsWith("mcp__")) return "done";
  const truncated = text.startsWith("Untrusted source data (TRUNCATED") ? " (truncated)" : "";
  try {
    const value = JSON.parse(text.slice(text.indexOf("\n") + 1)) as unknown;
    const list = Array.isArray(value) ? value : value && typeof value === "object" ? Object.values(value).find(Array.isArray) : undefined;
    return list ? `${plural(list.length, "result")}${truncated}` : `done${truncated}`;
  } catch { return `done${truncated}`; }
}

// Folds stream-json events into one bounded snapshot, rewritten atomically (tmp + rename) at most every delayMs.
// A function instead of a file path receives the snapshot JSON (the Slack bot renders it to Slack directly).
export class LiveLog {
  private state: LiveSnapshot = { tools: 0, lines: [], todos: [], status: "Starting" };
  private calls = new Map<string, { name: string; line?: LiveLine; input?: Record<string, unknown> }>();
  private tasks = new Map<string, LiveTodo>(); // TaskCreate/TaskUpdate list, by task id
  private timer?: ReturnType<typeof setTimeout>;
  private writing: Promise<void> = Promise.resolve();
  constructor(private file: string | ((body: string) => void | Promise<void>) = LIVE_FILE, private delayMs = 500) { this.schedule(); }

  record(message: CliMessage) {
    if (message.type === "assistant" && !message.parent_tool_use_id) {
      for (const block of message.message.content as Block[]) {
        if (block.type === "thinking" || block.type === "redacted_thinking") this.state.status = "Thinking";
        else if (block.type === "text" && block.text?.trim()) this.push({ text: clip(block.text, LIVE_LIMITS.text) });
        else if (block.type === "tool_use" && block.id && block.name) {
          const input = (block.input ?? {}) as Record<string, unknown>;
          if (block.name === "TodoWrite") {
            if (Array.isArray(input.todos)) this.state.todos = input.todos.slice(0, LIVE_LIMITS.todos).flatMap((item: Record<string, unknown>) =>
              typeof item?.content === "string" && ["pending", "in_progress", "completed"].includes(item.status as string)
                ? [{ content: clip(item.content, LIVE_LIMITS.todo), status: item.status as "pending", ...(typeof item.activeForm === "string" ? { activeForm: clip(item.activeForm, LIVE_LIMITS.todo) } : {}) }] : []);
            this.calls.set(block.id, { name: block.name });
            continue;
          }
          if (["TaskCreate", "TaskUpdate", "TaskGet", "TaskList"].includes(block.name)) {
            this.calls.set(block.id, { name: block.name, input });
            continue;
          }
          const line = { tool: clip(toolName(block.name), 100), text: argSummary(block.name, input) };
          this.state.tools++; this.push(line); this.calls.set(block.id, { name: block.name, line });
          this.state.status = `Running ${line.tool}`;
        }
      }
    } else if (message.type === "user" && !message.parent_tool_use_id && Array.isArray(message.message.content)) {
      for (const block of message.message.content as Block[]) {
        const call = block.type === "tool_result" && block.tool_use_id ? this.calls.get(block.tool_use_id) : undefined;
        if (!call) continue;
        this.calls.delete(block.tool_use_id!);
        if (call.input && !block.is_error) this.task(call.name, call.input, resultText(block));
        if (call.line) call.line.outcome = outcome(call.name, block);
        this.state.status = "Thinking";
      }
    } else return;
    this.schedule();
  }

  // Task ids come from the CLI's tool results ("Task #3 created…", TaskList "#3 [in_progress] subject").
  private task(name: string, input: Record<string, unknown>, result: string) {
    const str = (value: unknown) => typeof value === "string" ? clip(value, LIVE_LIMITS.todo) : undefined;
    if (name === "TaskCreate") {
      const id = /^Task #(\S+) created/.exec(result)?.[1];
      const content = str(input.subject);
      if (id && content) this.tasks.set(id, { content, status: "pending", ...(str(input.activeForm) ? { activeForm: str(input.activeForm) } : {}) });
    } else if (name === "TaskUpdate" && typeof input.taskId === "string") {
      const item = this.tasks.get(input.taskId);
      if (input.status === "deleted") this.tasks.delete(input.taskId);
      else if (item) this.tasks.set(input.taskId, { ...item,
        ...(STATUSES.includes(input.status as string) ? { status: input.status as LiveTodo["status"] } : {}),
        ...(str(input.subject) ? { content: str(input.subject) } : {}), ...(str(input.activeForm) ? { activeForm: str(input.activeForm) } : {}) });
    } else if (name === "TaskList") {
      const listed = [...result.matchAll(/^#(\S+) \[(pending|in_progress|completed)\] (.+)$/gm)];
      if (!listed.length && result.trim()) return;
      const previous = this.tasks; this.tasks = new Map();
      for (const [, id, status, subject] of listed)
        this.tasks.set(id, { ...previous.get(id), content: clip(previous.get(id)?.content ?? subject, LIVE_LIMITS.todo), status: status as LiveTodo["status"] });
    } else return;
    this.state.todos = [...this.tasks.values()].slice(0, LIVE_LIMITS.todos);
  }

  private push(line: LiveLine) {
    this.state.lines.push(line);
    if (this.state.lines.length > LIVE_LIMITS.lines) this.state.lines.shift();
  }
  private schedule() { this.timer ??= setTimeout(() => { this.timer = undefined; void this.write(); }, this.delayMs); }
  private write(): Promise<void> {
    const body = JSON.stringify(this.state);
    // Cosmetic: a failed write must never fail the run.
    const file = this.file;
    this.writing = this.writing.then(async () => {
      if (typeof file === "function") { await file(body); return; }
      await writeFile(`${file}.tmp`, body); await rename(`${file}.tmp`, file);
    }).catch(() => {});
    return this.writing;
  }
  async flush() { clearTimeout(this.timer); this.timer = undefined; await this.write(); }
}
