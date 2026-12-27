// Stop and background tasks in a Claude thread, driven by a fake `claude -p` stream (event shapes from Claude Code 2.1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Tally, interrupted, type CliMessage } from "../src/bot/cli";
import { INTERRUPTED } from "../src/bot/conversation";

const fake = vi.hoisted(() => ({ cli: undefined as any }));
vi.mock("../src/bot/workspace", () => ({ commitWorkspace: vi.fn(async () => undefined) }));
vi.mock("../src/bot/cli", async original => {
  const real = await original<typeof import("../src/bot/cli")>();
  class FakeCli {
    sent: unknown[] = []; interrupts = 0; capabilities = ["interrupt_receipt_v1"];
    private queue: CliMessage[] = []; private wake?: () => void; private done = false;
    exited = new Promise<number | null>(() => {});
    constructor() { fake.cli = this; }
    send(line: unknown) { this.sent.push(line); }
    emit(...messages: CliMessage[]) { this.queue.push(...messages); this.wake?.(); }
    close() { this.done = true; this.wake?.(); }
    kill() { this.close(); }
    async interrupt() { this.interrupts++; return false; }
    async *messages() {
      while (!this.done) {
        while (this.queue.length) yield this.queue.shift()!;
        if (!this.done) await new Promise<void>(resolve => { this.wake = resolve; });
      }
    }
  }
  return { ...real, Cli: FakeCli };
});
const { ThreadRun } = await import("../src/bot/thread");

const init: CliMessage = { type: "system", subtype: "init", session_id: "s1", capabilities: ["interrupt_receipt_v1"] };
const tasks = (n: number): CliMessage => ({ type: "system", subtype: "background_tasks_changed", tasks: Array.from({ length: n }, (_, i) => ({ task_id: `t${i}` })) });
const say = (text: string): CliMessage => ({ type: "assistant", message: { content: [{ type: "text", text }] }, parent_tool_use_id: null });
const result = (text: string): CliMessage => ({ type: "result", subtype: "success", is_error: false, result: text, session_id: "s1", terminal_reason: "completed" });
const aborted = (reason = "aborted_tools"): CliMessage => ({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s1", terminal_reason: reason });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

function setup() {
  const posts: string[] = [];
  const updates: any[] = [];
  const slack = {
    call: vi.fn(async (method: string, args: any) => { if (method === "chat.update") updates.push(args); return { ts: "9.9" }; }),
    postMarkdown: vi.fn(async (_c: string, text: string) => { posts.push(text); }),
    post: vi.fn(async () => ({})), uploadFiles: vi.fn(async () => []),
  };
  const deps: any = { slack, config: { work: "/tmp/w", model: "opus", maxTurns: 50, idleMs: 60_000, fenAdd: [] },
    store: { setSession: vi.fn() }, approver: { register: vi.fn(), unregister: vi.fn() }, signIn: { forget: vi.fn() } };
  const run = new ThreadRun(deps, { key: "C1:1.0", channel: "C1", ts: "1.0", owner: "U1" } as any, () => {});
  return { run, slack, posts, updates };
}

describe("interrupt results", () => {
  it("recognises Claude Code's aborted turns as interrupts, not API errors", () => {
    for (const reason of ["aborted_tools", "aborted_streaming", "interrupted"]) {
      const message = aborted(reason) as Extract<CliMessage, { type: "result" }>;
      expect(interrupted(message)).toBe(true);
      const tally = new Tally(); tally.observe(init); tally.observe(message);
      expect(tally.error).toBeUndefined();
    }
    expect(interrupted(result("ok") as any)).toBe(false);
  });
});

describe("Stop in a Claude thread", () => {
  beforeEach(() => { vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { fake.cli?.close(); vi.restoreAllMocks(); });

  it("says Interrupted after Stop", async () => {
    const { run, posts } = setup();
    await run.send("work", "U1");
    fake.cli.emit(init, say("starting"));
    await settle();
    expect(await run.stop()).toBe(true);
    fake.cli.emit(aborted());
    await settle();
    expect(posts).toEqual([INTERRUPTED]);
    expect(run.active).toBe(false);
  });

  it("keeps the turn and its Stop button open while background tasks run, then posts the final answer", async () => {
    const { run, posts } = setup();
    await run.send("work", "U1");
    fake.cli.emit(init, tasks(1), say("launched"), result("Waiting for the subagent."));
    await settle();
    expect(posts).toEqual(["Waiting for the subagent."]);
    expect(run.active).toBe(true);
    fake.cli.emit(tasks(0), say("done"), result("All finished."));
    await settle();
    expect(posts).toEqual(["Waiting for the subagent.", "All finished."]);
    expect(run.active).toBe(false);
  });

  it("stops a turn that is only waiting for background tasks", async () => {
    const { run, posts } = setup();
    await run.send("work", "U1");
    fake.cli.emit(init, tasks(1), result("Waiting for the subagent."));
    await settle();
    expect(await run.stop()).toBe(true);
    await settle();
    expect(fake.cli.interrupts).toBe(1);
    expect(posts).toEqual(["Waiting for the subagent.", INTERRUPTED]);
    expect(run.active).toBe(false);
    expect(await run.stop()).toBe(false);
  });

  it("shows a turn Claude starts by itself, with a Stop button, and posts its answer", async () => {
    const { run, posts, slack } = setup();
    await run.send("work", "U1");
    fake.cli.emit(init, result("First answer."));
    await settle();
    fake.cli.emit(say("a background task finished"), result("Follow-up."));
    await settle();
    expect(posts).toEqual(["First answer.", "Follow-up."]);
    expect(slack.call.mock.calls.filter(([method]) => method === "chat.postMessage")).toHaveLength(2); // two Working… messages
  });
});
