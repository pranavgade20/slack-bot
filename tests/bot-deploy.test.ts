import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deployer, parseTarget, pickByDate } from "../src/bot/deploy";
import { parseCommand } from "../src/bot/conversation";
import { Store } from "../src/bot/store";
import { Bot } from "../src/bot/bot";
import { Approver } from "../src/bot/approver";
import type { Config } from "../src/bot/config";

afterEach(() => { vi.restoreAllMocks(); });

describe("deploy targets", () => {
  it("parses commands", () => {
    expect(parseCommand("/deploy")).toEqual({ name: "deploy", arg: undefined });
    expect(parseCommand("/deploy  ABC1234")).toEqual({ name: "deploy", arg: "abc1234" });
    expect(parseCommand("/deploy 2026-11-20 14:30")).toEqual({ name: "deploy", arg: "2026-11-20 14:30" });
    expect(parseCommand("/rollback")).toEqual({ name: "rollback" });
  });

  it("reads main, commits and UK dates as inclusive cutoffs", () => {
    expect(parseTarget(undefined)).toEqual({ kind: "main" });
    expect(parseTarget("abc1234")).toEqual({ kind: "commit", ref: "abc1234" });
    const at = (a: string) => new Date((parseTarget(a) as { cutoff: number }).cutoff).toISOString();
    expect(at("2026-11-20")).toBe("2026-11-20T23:59:59.000Z");        // GMT
    expect(at("2026-07-01")).toBe("2026-07-01T22:59:59.000Z");        // BST
    expect(at("2026-07-01 09:15")).toBe("2026-07-01T08:15:59.000Z");
    expect(at("2026-07-01t09:15:10")).toBe("2026-07-01T08:15:10.000Z");
    expect(at("2026-07-01 09:15z")).toBe("2026-07-01T09:15:59.000Z");
    expect(at("2026-07-01 09:15-05:00")).toBe("2026-07-01T14:15:59.000Z");
    expect(parseTarget("yesterday")).toHaveProperty("error");
    expect(parseTarget("2026-13-01")).toHaveProperty("error");
  });

  it("picks the newest commit at or before the cutoff", () => {
    const log = "c 300\nb 200\na 100";
    expect(pickByDate(log, 250_000)).toBe("b");
    expect(pickByDate(log, 200_000)).toBe("b");
    expect(pickByDate(log, 99_000)).toBeUndefined();
  });
});

describe("Deployer", () => {
  const git = (cwd: string, args: string[], date?: string) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x",
      ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) } }).trim();
  function origin() {
    const repo = mkdtempSync(join(tmpdir(), "agi-origin-"));
    git(repo, ["init", "-q", "-b", "main"]);
    const commit = (msg: string, date: string) => { writeFileSync(join(repo, "f"), msg); git(repo, ["add", "-A"]); git(repo, ["commit", "-q", "-m", msg], date); return git(repo, ["rev-parse", "HEAD"]); };
    const one = commit("one", "2026-11-18T12:00:00Z"), two = commit("two", "2026-11-20T12:00:00Z"), three = commit("three", "2026-11-21T12:00:00Z");
    git(repo, ["checkout", "-q", "-b", "side"]); const side = commit("side", "2026-11-21T13:00:00Z"); git(repo, ["checkout", "-q", "main"]);
    return { repo, one, two, three, side };
  }
  const build: [string, string[]][] = [["sh", ["-c", "mkdir -p dist && git rev-parse HEAD > dist/bot.mjs"]]];

  it("resolves only commits on main, builds them and swaps the live link with a working rollback", async () => {
    const { repo, two, three, side } = origin();
    const data = mkdtempSync(join(tmpdir(), "agi-data-"));
    writeFileSync(join(data, "bot.mjs"), "hand-deployed");
    const d = new Deployer({ data, repo, steps: build, restartCmd: [], healthMs: 300 });
    expect((await d.resolve({ kind: "main" })).sha).toBe(three);
    expect((await d.resolve({ kind: "commit", ref: two.slice(0, 8) })).subject).toBe("two");
    expect((await d.resolve(parseTarget("2026-11-20") as any)).sha).toBe(two);
    await expect(d.resolve({ kind: "commit", ref: side.slice(0, 8) })).rejects.toThrow(/isn't on `main`/);
    await expect(d.resolve(parseTarget("2026-11-01") as any)).rejects.toThrow(/no commits/);

    const release = await d.build(two);
    expect(readFileSync(release, "utf8").trim()).toBe(two);
    await d.activate(release, { sha: two, channel: "C1", thread: "1.0", by: "U1" });
    expect(readlinkSync(join(data, "bot.mjs"))).toBe(release);
    expect(await d.settle()).toMatchObject({ ok: true, pending: { sha: two } });
    expect((await d.previous())?.path).toMatch(/manual-\d+\.mjs$/);

    // A release that never confirms is rolled back by the watchdog.
    const next = await d.build(three);
    await d.activate(next, { sha: three, channel: "C1", thread: "1.0", by: "U1" });
    await new Promise(r => setTimeout(r, 1500));
    expect(readlinkSync(join(data, "bot.mjs"))).toBe(release);
    expect(await d.settle()).toMatchObject({ ok: false, pending: { sha: three, previousSha: two } });
    expect(existsSync(d.pending)).toBe(false);
  });

  it("reports build failures with their output and leaves the live bot alone", async () => {
    const { repo, three } = origin();
    const data = mkdtempSync(join(tmpdir(), "agi-data-"));
    symlinkSync("/old.mjs", join(data, "bot.mjs"));
    const d = new Deployer({ data, repo, steps: [["sh", ["-c", "echo tests failed; exit 1"]]] });
    await d.resolve({ kind: "main" });
    await expect(d.build(three)).rejects.toMatchObject({ output: "tests failed" });
    expect(readlinkSync(join(data, "bot.mjs"))).toBe("/old.mjs");
  });
});

describe("/deploy in Slack", () => {
  const config: Config = { appToken: "xapp", botToken: "xoxb", allowedUsers: ["*"], allowedChannels: ["C1"], model: "m",
    data: "/tmp", work: "/tmp/w", seed: "/tmp/seed", approver: "/tmp/a.sock", idleMs: 1000, maxTurns: 10, fenAdd: [], deployers: ["U1"], agentUsers: [], deployRepo: "", trustedEmails: [] };
  function setup() {
    const posts: string[] = [], calls: { method: string; body: any }[] = [];
    const slack = { call: vi.fn(async (method: string, body: any) => { calls.push({ method, body }); return { ts: "p" }; }),
      post: vi.fn(async (_c: string, text: string) => { posts.push(text); return { ts: "x" }; }) } as any;
    const deployer = {
      resolve: vi.fn(async () => ({ sha: "b".repeat(40), subject: "new", date: "2026-11-21" })),
      current: vi.fn(async () => ({ path: "/r/a.mjs", sha: "a".repeat(40) })),
      build: vi.fn(async () => "/r/b.mjs"), activate: vi.fn(async () => {}), previous: vi.fn(async () => undefined), settle: vi.fn(async () => undefined),
    };
    const store = new Store(":memory:");
    const bot = new Bot(slack, config, store, new Approver("/tmp/unused.sock"), "UBOT", "/tmp/home", deployer as any);
    bot.pollMs = 5;
    const restart = vi.fn(); bot.restart = restart;
    const busy = { active: true, close: vi.fn(), send: vi.fn(async () => {}) };
    const sends: string[] = [];
    (bot as any).runs.set("C1:9.0", busy);
    (bot as any).run = (key: string) => key === "C1:9.0" ? busy : { send: async (text: string) => { sends.push(text); } };
    vi.spyOn(bot.signIn, "signedIn").mockReturnValue(true);
    const deliver = async (event: any) => { bot.handle({ type: "events_api", payload: { event_id: String(Math.random()), event } }); await new Promise(r => setTimeout(r, 30)); };
    return { bot, posts, calls, deployer, restart, busy, sends, deliver, store };
  }

  it("only lets deployers deploy", async () => {
    const { posts, deployer, deliver } = setup();
    await deliver({ type: "app_mention", user: "U2", channel: "C1", ts: "1.0", text: "<@UBOT> /deploy" });
    expect(posts[0]).toMatch(/Only <@U1>/);
    expect(deployer.resolve).not.toHaveBeenCalled();
  });

  it("lets a deployer /deploy from someone else's thread, but not other guests", async () => {
    const { posts, deployer, deliver, store } = setup();
    store.claim("C1:5.0", "C1", "5.0", "U2");
    await deliver({ type: "message", user: "U3", channel: "C1", ts: "5.1", thread_ts: "5.0", text: "/deploy" });
    expect(deployer.resolve).not.toHaveBeenCalled();
    expect(posts.some(p => /Only <@U1>/.test(p))).toBe(false); // treated as a guest message, not a deploy
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "5.2", thread_ts: "5.0", text: "/deploy" });
    expect(deployer.resolve).toHaveBeenCalled();
  });

  it("builds, waits for running turns while queueing new messages, then restarts; replays them on start", async () => {
    const { bot, posts, calls, deployer, restart, busy, sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> /deploy" });
    expect(deployer.build).toHaveBeenCalledWith("b".repeat(40));
    expect(posts.at(-1)).toMatch(/waiting for 1 running task/);
    await deliver({ type: "app_mention", user: "U3", channel: "C1", ts: "2.0", text: "<@UBOT> new question" });
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "9.1", thread_ts: "9.0", text: "more for the busy run" });
    expect(calls).toContainEqual(expect.objectContaining({ method: "reactions.add", body: expect.objectContaining({ timestamp: "2.0", name: "hourglass_flowing_sand" }) }));
    expect(sends).toEqual([]);
    expect(restart).not.toHaveBeenCalled();
    busy.active = false;
    await new Promise(r => setTimeout(r, 50));
    expect(busy.close).toHaveBeenCalled();
    expect(deployer.activate).toHaveBeenCalledWith("/r/b.mjs", expect.objectContaining({ sha: "b".repeat(40), by: "U1", thread: "1.0" }));
    expect(restart).toHaveBeenCalledOnce();
    await bot.started();
    expect(sends).toEqual(["new question"]);
  });

  it("gives up on cancel without restarting and answers queued messages", async () => {
    const { posts, deployer, restart, sends, deliver } = setup();
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> /deploy 2026-11-20" });
    await deliver({ type: "app_mention", user: "U3", channel: "C1", ts: "2.0", text: "<@UBOT> hi" });
    await deliver({ type: "message", user: "U1", channel: "C1", ts: "1.1", thread_ts: "1.0", text: "/deploy cancel" });
    await new Promise(r => setTimeout(r, 50));
    expect(posts.at(-1)).toMatch(/Deploy cancelled/);
    expect(deployer.activate).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(sends).toEqual(["hi"]);
  });

  it("says when it's already running the target", async () => {
    const { posts, deployer, deliver } = setup();
    deployer.resolve.mockResolvedValue({ sha: "a".repeat(40), subject: "same", date: "d" });
    await deliver({ type: "app_mention", user: "U1", channel: "C1", ts: "1.0", text: "<@UBOT> /deploy" });
    expect(posts.at(-1)).toMatch(/Already running `aaaaaaa`/);
    expect(deployer.build).not.toHaveBeenCalled();
  });
});
