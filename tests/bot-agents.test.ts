import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpOutput, AgentOutput, agentCommand, permissionBlocks, preamble } from "../src/bot/agents";
import { AcpClient } from "../src/bot/acp";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { parseCommand } from "../src/bot/conversation";
import { fenArgs } from "../src/bot/fen";
import { Store } from "../src/bot/store";
import { Approver } from "../src/bot/approver";
import { Bot } from "../src/bot/bot";
import type { Config } from "../src/bot/config";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const config: Config = { appToken: "xapp", botToken: "xoxb", allowedUsers: ["*"], allowedChannels: ["C1"], model: "claude-opus-5-6",
  data: "/tmp", work: "/tmp/w", seed: "/tmp/seed", approver: "/tmp/a.sock", idleMs: 1000, maxTurns: 10, fenAdd: [], deployers: [], agentUsers: ["U1"], deployRepo: "", trustedEmails: [] };
afterEach(() => { vi.restoreAllMocks(); });

describe("agent commands", () => {
  it("parses /codex, /agy and /claude, keeping the message as typed", () => {
    expect(parseCommand("/codex")).toEqual({ name: "agent", agent: "codex" });
    expect(parseCommand("/AGY Fix the README\nthen test")).toEqual({ name: "agent", agent: "antigravity", prompt: "Fix the README\nthen test" });
    expect(parseCommand("/antigravity  ")).toEqual({ name: "agent", agent: "antigravity" });
    expect(parseCommand("/claude hi")).toEqual({ name: "agent", agent: "claude", prompt: "hi" });
    expect(parseCommand("/codexy")).toBeUndefined();
  });

  it("runs codex and antigravity through fen without an account or approver", () => {
    expect(fenArgs({ tool: "codex", workspace: "/w", runId: "R", add: ["github"] }, ["exec", "-"]))
      .toEqual(["-n", "fen", "run", "--foreground", "--workspace", "/w", "--run-id", "R", "--add", "github", "codex", "exec", "-"]);
    expect(() => fenArgs({ tool: "codex", account: "U1", workspace: "/w" }, [])).toThrow();
    expect(() => fenArgs({ tool: "antigravity", workspace: "/w", approver: "/a.sock" }, [])).toThrow();
    // Antigravity keeps its own permission prompts (answered over ACP) with --auto.
    expect(fenArgs({ tool: "antigravity", workspace: "/w", runId: "R", auto: true }, ["acp"]))
      .toEqual(["-n", "fen", "run", "--foreground", "--workspace", "/w", "--run-id", "R", "--auto", "antigravity", "acp"]);
    expect(() => fenArgs({ workspace: "/w" }, [])).toThrow(); // claude still needs an account
  });

  it("builds each CLI's one-shot command, resuming the session", () => {
    expect(agentCommand("codex", null, "hi")).toEqual({ args: ["exec", "--json", "--skip-git-repo-check", "-"], stdin: "hi" });
    expect(agentCommand("codex", "T1", "hi").args).toEqual(["exec", "--json", "--skip-git-repo-check", "resume", "T1", "-"]);
    expect(agentCommand("antigravity", "C9", "-x")).toEqual({ args: ["acp"] });
    expect(preamble("antigravity")).toContain("permission prompts go to the thread owner");
    expect(preamble("codex")).toContain("/workspace/CLAUDE.md");
  });
});

describe("agent output", () => {
  it("reads Codex JSON Lines: thread id, last agent message, steps and errors", () => {
    const out = new AgentOutput("codex");
    for (const line of [
      `{"type":"thread.started","thread_id":"T1"}`, `{"type":"turn.started"}`, "not json",
      `{"type":"item.completed","item":{"id":"1","type":"reasoning","text":"…"}}`,
      `{"type":"item.completed","item":{"id":"2","type":"command_execution","command":"ls"}}`,
      `{"type":"item.completed","item":{"id":"3","type":"agent_message","text":"Done."}}`,
      `{"type":"turn.completed","usage":{"input_tokens":1}}`]) out.line(line);
    expect(out.finish()).toEqual({ session: "T1", answer: "Done.", steps: 1 });
    const failed = new AgentOutput("codex");
    failed.line(`{"type":"turn.failed","error":{"message":"usage limit"}}`);
    expect(failed.finish().error).toBe("usage limit");
  });

  it("folds ACP updates: the answer is the text after the last tool call", () => {
    const out = new AcpOutput();
    const chunk = (text: string) => ({ sessionId: "S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
    out.update(chunk("Let me look."));
    out.update({ sessionId: "S", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls" } });
    out.update({ sessionId: "S", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
    out.update(chunk("Done, "));
    out.update(chunk("all good."));
    expect(out.finish("end_turn")).toEqual({ steps: 1, answer: "Done, all good." });
    expect(new AcpOutput().finish("max_tokens").error).toBe("stopped: max_tokens");
  });

  it("offers one button per permission option, valued by prompt and index", () => {
    const blocks: any[] = permissionBlocks("U1", "Antigravity", "P1", { sessionId: "S", toolCall: { title: "git push origin main", rawInput: { CommandLine: "git push origin main" } },
      options: [{ optionId: "a1", name: "Allow once", kind: "allow_once" }, { optionId: "a2", name: "Always allow `git push`", kind: "allow_always" },
        { optionId: "r1", name: "Reject", kind: "reject_once" }] });
    expect(blocks[0].text.text).toBe("<@U1>, Antigravity asks for permission: *git push origin main*");
    const buttons = blocks.at(-1).elements;
    expect(buttons.map((b: any) => [b.text.text, b.value, b.style])).toEqual([
      ["Allow once", "P1:0", "primary"], ["Always allow `git push`", "P1:1", undefined], ["Reject", "P1:2", "danger"]]);
  });
});

describe("ACP client", () => {
  it("matches responses, routes updates and answers permission requests", async () => {
    const toAgent = new PassThrough(), fromAgent = new PassThrough();
    const updates: any[] = [];
    const client = new AcpClient(toAgent, fromAgent, { update: params => updates.push(params),
      permission: async params => ({ outcome: "selected", optionId: params.options[1].optionId }) });
    const sent: any[] = [];
    createInterface({ input: toAgent }).on("line", line => sent.push(JSON.parse(line)));
    const result = client.request("initialize", { protocolVersion: 1 });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    fromAgent.write("log line, not JSON\n");
    fromAgent.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "S", update: { sessionUpdate: "plan" } } }) + "\n");
    fromAgent.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission",
      params: { sessionId: "S", toolCall: {}, options: [{ optionId: "o1", name: "Allow once", kind: "allow_once" }, { optionId: "o2", name: "Always", kind: "allow_always" }] } }) + "\n");
    fromAgent.write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "fs/read_text_file", params: {} }) + "\n");
    fromAgent.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\n");
    expect(await result).toEqual({ protocolVersion: 1 });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(updates).toEqual([{ sessionId: "S", update: { sessionUpdate: "plan" } }]);
    expect(sent).toContainEqual({ jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "o2" } } });
    expect(sent.find(m => m.id === 8).error.code).toBe(-32601);
    const pending = client.request("session/prompt", {});
    fromAgent.end();
    await expect(pending).rejects.toThrow("the agent exited");
  });
});

describe("agent threads", () => {
  function setup() {
    const posts: string[] = [];
    const slack = { call: vi.fn(async () => ({ ts: "p" })), post: vi.fn(async (_c: string, text: string) => { posts.push(text); return { ts: "x" }; }) } as any;
    const store = new Store(":memory:");
    const bot = new Bot(slack, config, store, new Approver("/tmp/unused.sock"), "UBOT", "/tmp/home");
    const sends: [string, string, string][] = [];
    (bot as any).run = (key: string) => ({ send: async (text: string, from: string) => { sends.push([key, text, from]); } });
    vi.spyOn(bot.signIn, "signedIn").mockReturnValue(false);
    vi.spyOn(bot.signIn, "check").mockResolvedValue({ loggedIn: false });
    const deliver = async (event: any) => { bot.handle({ type: "events_api", payload: { event_id: String(Math.random()), event } }); await new Promise(r => setTimeout(r, 10)); };
    return { store, sends, posts, deliver };
  }

  it("switches an allowed owner's thread and sends the message without a Claude sign-in", async () => {
    const { store, sends, posts, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> /codex Fix It" });
    expect(store.thread("C1:1.0")?.agent).toBe("codex");
    expect(sends).toEqual([["C1:1.0", "Fix It", "U1"]]);
    store.setAgentSession("C1:1.0", "T1");
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "more" });
    expect(sends.at(-1)).toEqual(["C1:1.0", "more", "U1"]);
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.2", thread_ts: "1.0", text: "/agy" });
    expect(store.thread("C1:1.0")).toMatchObject({ agent: "antigravity", agent_session: null });
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.3", thread_ts: "1.0", text: "/claude" });
    expect(store.thread("C1:1.0")?.agent).toBeNull();
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.4", thread_ts: "1.0", text: "back on claude" });
    expect(sends).toHaveLength(2); // signed out of Claude: not sent
    expect(posts.some(p => /back on Claude Code/.test(p))).toBe(true);
  });

  it("refuses people outside AGI_AGENT_USERS", async () => {
    const { store, sends, posts, deliver } = setup();
    await deliver({ type: "app_mention", user: "U2", channel: "C1", ts: "2.0", text: "<@UBOT> /agy hello" });
    expect(store.thread("C1:2.0")?.agent).toBeNull();
    expect(sends).toEqual([]);
    expect(posts[0]).toContain("<@U1>");
  });
});

describe("store migration", () => {
  it("adds the agent columns to an existing database", () => {
    const path = join(mkdtempSync(join(tmpdir(), "agi-store-")), "state.db");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE threads (key TEXT PRIMARY KEY, channel TEXT NOT NULL, ts TEXT NOT NULL, owner TEXT NOT NULL, session TEXT, model TEXT, created REAL NOT NULL);
      INSERT INTO threads VALUES ('C1:1', 'C1', '1', 'U1', 'S', NULL, 0);`);
    db.close();
    const store = new Store(path);
    expect(store.thread("C1:1")).toMatchObject({ session: "S", agent: null, agent_session: null });
    store.setAgent("C1:1", "codex");
    expect(new Store(path).thread("C1:1")?.agent).toBe("codex");
  });
});
