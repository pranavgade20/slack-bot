import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const disk = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn(async (path: string, body: string) => { disk.set(path, body); }),
  rename: vi.fn(async (from: string, to: string) => { disk.set(to, disk.get(from)!); disk.delete(from); }),
}));
import { LiveLog, argSummary, outcome } from "../src/bot/live";
import { LIVE_FILE, markdownChunks, parseLive, summaryView, updateDue, workingView, type LiveSnapshot } from "../src/bot/transcript";

const assistant = (...content: unknown[]) => ({ type: "assistant", parent_tool_use_id: null, message: { content } }) as any;
const result = (tool_use_id: string, content: unknown, is_error = false) => ({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id, content, is_error }] } }) as any;
const flat = (view: { blocks: unknown[] }) => JSON.stringify(view.blocks);
const text = (view: { blocks: any[] }) => view.blocks[0].elements.map((s: any) => s.elements.map((e: any) => e.text).join("")).join("|");

beforeEach(() => { disk.clear(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

describe("runner live log", () => {
  it("records tool calls, counts, and todos without tool results", async () => {
    const log = new LiveLog();
    log.record(assistant({ type: "thinking", thinking: "secret plan" }, { type: "text", text: "Let me look\nthat up." }));
    log.record(assistant({ type: "tool_use", id: "t1", name: "mcp__sources__missive_list_conversations", input: { email: "alice@example.org" } }));
    log.record(result("t1", [{ type: "text", text: 'Untrusted source data:\n{"conversations":[{"subject":"Private salary"},{"subject":"x"}]}' }]));
    log.record(assistant({ type: "tool_use", id: "t2", name: "mcp__repository__github_read_file", input: { baseCommit: "a".repeat(40), path: "src/agi/sandbox.ts", startLine: 1, maxLines: 200 } }));
    log.record(result("t2", "Source unavailable", true));
    log.record(assistant({ type: "tool_use", id: "t3", name: "TodoWrite", input: { todos: [
      { content: "Read the code", status: "completed", activeForm: "Reading the code" },
      { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
      { content: "Open PR", status: "pending", activeForm: "Opening PR" }] } }));
    log.record(result("t3", "Todos updated"));
    await log.flush();
    const snapshot = parseLive(disk.get(LIVE_FILE))!;
    expect(snapshot.tools).toBe(2);
    expect(snapshot.lines).toEqual([
      { text: "Let me look that up." },
      { tool: "missive_list_conversations", text: 'email: "alice@example.org"', outcome: "2 results" },
      { tool: "github_read_file", text: "src/agi/sandbox.ts:1-200", outcome: "error" },
    ]);
    expect(snapshot.todos.map(t => t.status)).toEqual(["completed", "in_progress", "pending"]);
    expect(disk.get(LIVE_FILE)).not.toMatch(/salary|secret plan|unavailable/i);
  });
  it("throttles writes and keeps the snapshot bounded", async () => {
    const log = new LiveLog(LIVE_FILE, 500);
    for (let i = 0; i < 100; i++) log.record(assistant({ type: "tool_use", id: `t${i}`, name: "Grep", input: { pattern: "x".repeat(500) } }));
    expect(disk.has(LIVE_FILE)).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    const snapshot = parseLive(disk.get(LIVE_FILE))!;
    expect(snapshot.tools).toBe(100); expect(snapshot.lines).toHaveLength(40);
    expect(snapshot.lines[0].text.length).toBeLessThanOrEqual(120);
  });
  it("summarizes arguments like Claude Code and never includes written content", () => {
    expect(argSummary("Write", { file_path: "/workspace/memory/prefs.md", content: "private" })).toBe("memory/prefs.md");
    expect(argSummary("mcp__repository__github_create_pull_request", { title: "Fix", body: "long", changes: [{}, {}] })).toBe('"Fix", 2 files');
    expect(outcome("Read", { type: "tool_result", content: "a\nb\nc" })).toBe("3 lines");
    expect(outcome("mcp__sources__google_search", { type: "tool_result", content: "Untrusted source data (TRUNCATED: narrow):\n[1,2]" })).toBe("2 results (truncated)");
  });
  // Tool results as the CLI 2.1.311 writes them (recorded against a stub API).
  it("renders the checklist from TaskCreate/TaskUpdate/TaskList without counting them as tools", async () => {
    const log = new LiveLog();
    log.record(assistant({ type: "tool_use", id: "c1", name: "TaskCreate", input: { subject: "Search docs", description: "d", activeForm: "Searching docs" } },
      { type: "tool_use", id: "c2", name: "TaskCreate", input: { subject: "Write answer", description: "d" } }));
    log.record(result("c1", "Task #1 created successfully: Search docs"));
    log.record(result("c2", "Task #2 created successfully: Write answer"));
    log.record(assistant({ type: "tool_use", id: "u1", name: "TaskUpdate", input: { taskId: "1", status: "in_progress" } }));
    log.record(result("u1", "Updated task #1 status"));
    await log.flush();
    let snapshot = parseLive(disk.get(LIVE_FILE))!;
    expect(snapshot.tools).toBe(0);
    expect(snapshot.todos).toEqual([{ content: "Search docs", status: "in_progress", activeForm: "Searching docs" }, { content: "Write answer", status: "pending" }]);
    log.record(assistant({ type: "tool_use", id: "u2", name: "TaskUpdate", input: { taskId: "2", status: "deleted" } }));
    log.record(result("u2", "Updated task #2 deleted"));
    log.record(assistant({ type: "tool_use", id: "u3", name: "TaskUpdate", input: { taskId: "9", status: "completed" } }));
    log.record(result("u3", "Task not found", true));
    await log.flush();
    expect(parseLive(disk.get(LIVE_FILE))!.todos.map(t => t.content)).toEqual(["Search docs"]);
    // TaskList is authoritative, e.g. after --resume restored tasks this process never saw created.
    log.record(assistant({ type: "tool_use", id: "l1", name: "TaskList", input: {} }));
    log.record(result("l1", "#1 [completed] Search docs\n#3 [pending] Open PR"));
    await log.flush();
    snapshot = parseLive(disk.get(LIVE_FILE))!;
    expect(snapshot.todos).toEqual([{ content: "Search docs", status: "completed", activeForm: "Searching docs" }, { content: "Open PR", status: "pending" }]);
  });
});

const snapshot: LiveSnapshot = { tools: 2, status: "Thinking", lines: [
  { tool: "google_search", text: 'query: "Example <!channel> <@U123>"', outcome: "8 results" },
  { text: "Found it." },
], todos: [{ content: "Search", status: "completed" }, { content: "Summarize", status: "in_progress", activeForm: "Summarizing" }, { content: "Reply", status: "pending" }] };

describe("working message", () => {
  it("renders steps, outcomes, status, and checklist literally", () => {
    const view = workingView(snapshot, { elapsedMs: 100_000, paused: false });
    expect(text(view)).toBe('⏺ google_search(query: "Example ‹!channel> ‹@U123>")\n  ⎿  8 results\n⏺ Found it.\n|✻ Summarizing… (1m 40s · 2 tool calls)|  ☑ Search\n  ◐ Summarize\n  ☐ Reply\n');
    expect(flat(view)).not.toContain("<!channel>"); expect(flat(view)).not.toContain("<@U123>");
    expect(view.text).toBe("AGI Bot is working…");
    expect(text(workingView(snapshot, { elapsedMs: 0, paused: true }))).toContain("⏸ Waiting for approval…");
  });
  it("keeps only the latest lines", () => {
    const long = { ...snapshot, todos: [], lines: Array.from({ length: 30 }, (_, i) => ({ tool: "Grep", text: `p${i}` })) };
    const rendered = text(workingView(long, { elapsedMs: 0, paused: false }));
    expect(rendered).toMatch(/^… 18 earlier steps\n/); expect(rendered).toContain("Grep(p29)"); expect(rendered).not.toContain("Grep(p17)");
  });
  it("throttles edits and ignores elapsed-only changes until the refresh interval", () => {
    const key = workingView(snapshot, { elapsedMs: 0, paused: false }).key;
    expect(workingView(snapshot, { elapsedMs: 5000, paused: false }).key).toBe(key);
    expect(updateDue({ runId: "r" }, key, Date.parse("2026-10-28T09:00:00Z"))).toBe(true);
    expect(updateDue({ runId: "r", key: "old", at: 1000 }, key, 2000)).toBe(false);
    expect(updateDue({ runId: "r", key: "old", at: 1000 }, key, 4000)).toBe(true);
    expect(updateDue({ runId: "r", key, at: 1000 }, key, 5000)).toBe(false);
    expect(updateDue({ runId: "r", key, at: 1000 }, key, 11_000)).toBe(true);
    expect(updateDue({ runId: "r", key: "old", at: 0, backoffUntil: 20_000 }, key, 10_000)).toBe(false);
    expect(updateDue({ runId: "r", off: true }, key, 10_000)).toBe(false);
  });
  it("collapses to a one-line summary", () => {
    expect(summaryView(12, 100_000, { done: 3, total: 3 }).text).toBe("⏺ 12 tool calls · 1m 40s · 3/3 tasks");
    expect(summaryView(1, 5000).text).toBe("⏺ 1 tool call · 5s");
  });
  it("rejects malformed or oversized snapshots", () => {
    expect(parseLive("{")).toBeUndefined();
    expect(parseLive(JSON.stringify({ ...snapshot, tools: -1 }))).toBeUndefined();
    expect(parseLive("x".repeat(70_000))).toBeUndefined();
  });
});

describe("markdown chunking", () => {
  it("keeps short answers whole", () => { expect(markdownChunks("# Hi\n**bold**")).toEqual(["# Hi\n**bold**"]); });
  it("splits on lines within the limit and reopens code fences", () => {
    const answer = ["intro", "```ts", ...Array.from({ length: 50 }, (_, i) => `line ${i}`), "```", "outro"].join("\n");
    const chunks = markdownChunks(answer, 120);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(130);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(chunks.join("\n").replace(/\n```\n```ts/g, "")).toBe(answer);
  });
  it("hard-splits a single oversized line", () => {
    const chunks = markdownChunks("x".repeat(250), 100);
    expect(chunks.join("")).toBe("x".repeat(250)); expect(chunks.every(c => c.length <= 100)).toBe(true);
  });
});
