import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { fenArgs, newRunId } from "../src/bot/fen";
import { Approver } from "../src/bot/approver";
import { Store } from "../src/bot/store";
import { Bot } from "../src/bot/bot";
import type { Config } from "../src/bot/config";
import { labelMessage } from "../src/bot/thread";
import { londonDate, nextLondon } from "../src/bot/dream";
import { commitWorkspace, ensureWorkspace } from "../src/bot/workspace";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";

const config: Config = { appToken: "xapp", botToken: "xoxb", allowedUsers: ["*"], allowedChannels: ["C1"], model: "claude-opus-5-6",
  data: "/tmp", work: "/tmp/w", seed: "/tmp/seed", approver: "/tmp/a.sock", idleMs: 1000, maxTurns: 10, fenAdd: [], deployers: [], agentUsers: ["U1"], deployRepo: "", trustedEmails: [] };
afterEach(() => { vi.restoreAllMocks(); });

describe("fen invocation", () => {
  it("runs claude on the owner's account in auto mode with the bot as approver", () => {
    expect(fenArgs({ account: "U1", workspace: "/home/example/agi/channels/C1", runId: "20261117-120000-0123abcd", approver: "/home/example/.agi/approve.sock" }, ["-p"]))
      .toEqual(["-n", "fen", "run", "--foreground", "--account", "U1", "--workspace", "/home/example/agi/channels/C1", "--run-id", "20261117-120000-0123abcd",
        "--auto", "--approver", "/home/example/.agi/approve.sock", "claude", "-p"]);
    expect(() => fenArgs({ account: "../x", workspace: "/w" }, [])).toThrow();
    expect(fenArgs({ account: "U1", workspace: "/w", add: ["github"] }, ["-p"]).slice(-4)).toEqual(["--add", "github", "claude", "-p"]);
    expect(newRunId(new Date(Date.UTC(2026, 10, 17, 9, 5, 3)))).toMatch(/^20261117-090503-[0-9a-f]{8}$/);
  });
});

describe("approver socket", () => {
  const ask = (path: string, line: string) => new Promise<any>(resolve => {
    const socket = connect(path, () => socket.write(line + "\n"));
    let data = ""; socket.on("data", chunk => { data += chunk; }); socket.on("end", () => resolve(JSON.parse(data)));
  });
  it("routes a request to its run's thread and denies unknown runs", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "agi-")), "a.sock");
    const approver = new Approver(path); await approver.listen();
    const asker = vi.fn(async () => ({ behavior: "allow" as const }));
    approver.register("run-1", asker);
    expect(await ask(path, JSON.stringify({ run_id: "run-1", tool_name: "Bash", tool_input: { command: "ls" } }))).toEqual({ behavior: "allow" });
    expect(asker).toHaveBeenCalledWith(expect.objectContaining({ tool_name: "Bash" }));
    expect((await ask(path, JSON.stringify({ run_id: "other", tool_name: "Bash", tool_input: {} }))).behavior).toBe("deny");
    expect((await ask(path, "not json")).behavior).toBe("deny");
  });
});

describe("thread routing", () => {
  function setup(extra: Partial<Config> = {}) {
    const calls: { method: string; body: any }[] = [];
    const slack = { call: vi.fn(async (method: string, body: any) => { calls.push({ method, body }); return { ts: `p${calls.length}`, view: { id: "V" } }; }),
      post: vi.fn(async () => ({ ts: "x" })) } as any;
    const store = new Store(":memory:");
    const bot = new Bot(slack, { ...config, ...extra }, store, new Approver("/tmp/unused.sock"), "UBOT", "/tmp/home");
    const sends: [string, string, string][] = [];
    (bot as any).run = (key: string) => ({ send: async (text: string, from: string) => { sends.push([key, text, from]); } });
    vi.spyOn(bot.signIn, "signedIn").mockReturnValue(true);
    const deliver = async (event: any, id = String(Math.random())) => { bot.handle({ type: "events_api", payload: { event_id: id, event } }); await new Promise(r => setTimeout(r, 10)); };
    return { bot, store, calls, sends, deliver, slack };
  }

  it("lets the mentioner own a new thread and sends owner replies straight to Claude", async () => {
    const { store, sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> hello" });
    expect(store.thread("C1:1.0")?.owner).toBe("U1");
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "more" });
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.2", thread_ts: "1.0", text: "<@UBOT> dup of a mention" }); // handled as app_mention
    expect(sends).toEqual([["C1:1.0", "hello", "U1"], ["C1:1.0", "more", "U1"]]);
  });

  it("holds others' messages until the owner reacts with 👍", async () => {
    const { store, calls, sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> hello" });
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "also check X" });
    const prompt = calls.find(c => c.method === "chat.postMessage" && /wants to add/.test(c.body.text))!;
    expect(prompt.body.text).toContain("<@U1>");
    const promptTs = `p${calls.indexOf(prompt) + 1}`;
    await deliver({ type: "reaction_added", user: "U2", reaction: "+1", item: { type: "message", ts: promptTs } }); // not the owner
    await deliver({ type: "reaction_added", user: "U1", reaction: "heart", item: { type: "message", ts: promptTs } });
    expect(sends).toHaveLength(1);
    await deliver({ type: "reaction_added", user: "U1", reaction: "+1", item: { type: "message", ts: promptTs } });
    expect(sends.at(-1)).toEqual(["C1:1.0", "also check X", "U2"]);
    expect(store.takePending(promptTs)).toBeUndefined();
  });

  it("lets a 🚀'd guest's later messages through without asking, but not their commands", async () => {
    const { store, calls, sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> hello" });
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "first" });
    const prompt = calls.find(c => c.method === "chat.postMessage" && /wants to add/.test(c.body.text))!;
    expect(prompt.body.text).toContain(":rocket:");
    await deliver({ type: "reaction_added", user: "U2", reaction: "rocket", item: { type: "message", ts: `p${calls.indexOf(prompt) + 1}` } }); // not the owner
    expect(store.isGuest("C1:1.0", "U2")).toBe(false);
    await deliver({ type: "reaction_added", user: "U1", reaction: "rocket", item: { type: "message", ts: `p${calls.indexOf(prompt) + 1}` } });
    expect(calls).toContainEqual(expect.objectContaining({ method: "chat.update", body: expect.objectContaining({ text: expect.stringContaining(":rocket:") }) }));
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.2", thread_ts: "1.0", text: "second" });
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.3", thread_ts: "1.0", text: "/clear" });
    await deliver({ type: "message", user: "U3", channel: "C1", ts: "1.4", thread_ts: "1.0", text: "stranger" });
    expect(sends).toEqual([["C1:1.0", "hello", "U1"], ["C1:1.0", "first", "U2"], ["C1:1.0", "second", "U2"], ["C1:1.0", "/clear", "U2"]]);
    expect(calls.filter(c => c.method === "chat.postMessage" && /wants to add/.test(c.body.text))).toHaveLength(2); // only U3 asked again
    expect(store.isGuest("C1:2.0", "U2")).toBe(false);
  });

  it("lets people whose Slack email is in AGI_TRUSTED_EMAILS into any thread without asking", async () => {
    const { calls, sends, deliver, slack } = setup({ trustedEmails: ["alex@example.org"] });
    const emails: Record<string, string> = { U2: "Alex@example.org", U3: "someone@example.com" };
    slack.call.mockImplementation(async (method: string, body: any) => {
      calls.push({ method, body });
      return method === "users.info" ? { user: { profile: { email: emails[body.user] } } } : { ts: `p${calls.length}` };
    });
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> hello" });
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "trusted" });
    await deliver({ type: "message", user: "U2", channel: "C1", ts: "1.2", thread_ts: "1.0", text: "again" });
    await deliver({ type: "message", user: "U3", channel: "C1", ts: "1.3", thread_ts: "1.0", text: "stranger" });
    expect(sends).toEqual([["C1:1.0", "hello", "U1"], ["C1:1.0", "trusted", "U2"], ["C1:1.0", "again", "U2"]]);
    expect(calls.filter(c => c.method === "users.info" && c.body.user === "U2")).toHaveLength(1); // cached
    expect(calls.filter(c => c.method === "chat.postMessage" && /wants to add/.test(c.body.text))).toHaveLength(1);
  });

  it("ignores other channels, bots, unknown threads and redelivered events", async () => {
    const { sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C9", ts: "1.0", text: "<@UBOT> hi" });
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "2.0", text: "<@UBOT> hi", bot_id: "B1" });
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "3.1", thread_ts: "3.0", text: "no bot here" });
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "4.0", text: "<@UBOT> once" }, "same");
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "4.0", text: "<@UBOT> once" }, "same");
    expect(sends).toEqual([["C1:4.0", "once", "U1"]]);
  });

  it("asks a signed-out user to sign in instead of running", async () => {
    const { bot, calls, sends, deliver, slack } = setup();
    vi.spyOn(bot.signIn, "signedIn").mockReturnValue(false);
    vi.spyOn(bot.signIn, "check").mockResolvedValue({ loggedIn: false });
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> hi" });
    expect(sends).toHaveLength(0);
    expect(calls).toContainEqual(expect.objectContaining({ method: "reactions.add", body: expect.objectContaining({ timestamp: "1.0", name: "x" }) }));
    expect(slack.post).toHaveBeenCalledWith("C1", expect.stringContaining("Home"), "1.0");
  });

  it("answers the sign-in code modal synchronously and rejects malformed codes", () => {
    const { bot } = setup();
    const submit = vi.spyOn(bot.signIn, "submit").mockResolvedValue();
    const modal = (value: string) => bot.handle({ type: "interactive", payload: { type: "view_submission", user: { id: "U1" },
      view: { id: "V1", callback_id: "agi_sign_in_code", state: { values: { code: { value: { value } } } } } } });
    expect(modal("two words")).toMatchObject({ response_action: "errors" });
    expect(modal("abc#def")).toMatchObject({ response_action: "update" });
    expect(submit).toHaveBeenCalledWith("U1", "V1", "abc#def");
  });
});

describe("daily dream schedule", () => {
  it("fires at 06:00 London time in winter (UTC) and summer (BST)", () => {
    expect(new Date(nextLondon(6, Date.UTC(2026, 11, 1, 3))).toISOString()).toBe("2026-12-01T06:00:00.000Z");
    expect(new Date(nextLondon(6, Date.UTC(2026, 11, 1, 7))).toISOString()).toBe("2026-12-02T06:00:00.000Z");
    expect(new Date(nextLondon(6, Date.UTC(2026, 6, 1, 4))).toISOString()).toBe("2026-07-01T05:00:00.000Z");
    expect(new Date(nextLondon(6, Date.UTC(2026, 6, 1, 5))).toISOString()).toBe("2026-07-02T05:00:00.000Z");
    // Across the clock change: 2027-03-28 01:00 UTC is when BST starts.
    expect(new Date(nextLondon(6, Date.UTC(2027, 2, 27, 12))).toISOString()).toBe("2027-03-28T05:00:00.000Z");
    expect(londonDate(Date.UTC(2026, 6, 1, 23, 30))).toBe("2026-07-02");
  });
  it("starts at most one dream per London day", async () => {
    const store = new Store(":memory:");
    expect(store.claimMeta("dream", "2026-11-18")).toBe(true);
    expect(store.claimMeta("dream", "2026-11-18")).toBe(false);
    expect(store.claimMeta("dream", "2026-11-19")).toBe(true);
  });
});

describe("shared workspace", () => {
  it("seeds a git repo once and commits each turn's changes, ignoring repos and media", async () => {
    const root = mkdtempSync(join(tmpdir(), "agi-ws-"));
    const seed = join(root, "seed"), ws = join(root, "ws");
    mkdirSync(join(seed, "repos"), { recursive: true });
    writeFileSync(join(seed, "CLAUDE.md"), "# guide\n");
    writeFileSync(join(seed, ".gitignore"), "/repos/*\n!/repos/README.md\n*.png\n");
    writeFileSync(join(seed, "repos", "README.md"), "repos\n");
    await ensureWorkspace(ws, seed);
    const log = () => execFileSync("git", ["-C", ws, "log", "--format=%an|%s"], { encoding: "utf8" }).trim().split("\n");
    expect(log()).toEqual(["AGI Bot|Seed the shared AGI workspace"]);
    writeFileSync(join(ws, "CLAUDE.md"), "# changed\n");
    await ensureWorkspace(ws, seed); // existing repo: untouched
    expect(existsSync(join(ws, ".git"))).toBe(true);
    expect(await commitWorkspace(ws, "turn: C1/1.0 by U1", "body")).toMatch(/^[0-9a-f]{7,}$/);
    mkdirSync(join(ws, "repos", "website"));
    writeFileSync(join(ws, "repos", "website", "x"), "x");
    writeFileSync(join(ws, "shot.png"), "png");
    expect(await commitWorkspace(ws, "turn: nothing tracked", "body")).toBeUndefined();
    expect(log()[0]).toBe("AGI Bot|turn: C1/1.0 by U1");
  });
});

describe("message labels", () => {
  it("names the author of every message, owner or not", () => {
    expect(labelMessage("hi", "U1", "U1")).toBe("Message from <@U1> (thread owner):\nhi");
    expect(labelMessage("also X", "U2", "U1")).toBe("Message from <@U2> (approved by <@U1>):\nalso X");
  });
});
