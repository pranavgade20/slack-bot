// Scheduled tasks: the schedule tool's arguments, the owner's approval, and the poll that starts due tasks.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/bot/store";
import { Bot } from "../src/bot/bot";
import { Approver } from "../src/bot/approver";
import { ThreadRun } from "../src/bot/thread";
import { parseCommand } from "../src/bot/conversation";
import type { Config } from "../src/bot/config";
import { GIVE_UP_MS, SCHEDULE_TOOL, describe as describeSpec, nextRun, parseSchedule, type Spec } from "../src/bot/schedule";

const config: Config = { appToken: "xapp", botToken: "xoxb", allowedUsers: ["*"], allowedChannels: ["C1"], model: "claude-opus-5-6",
  data: "/tmp", work: "/tmp/w", seed: "/tmp/seed", approver: "/tmp/a.sock", idleMs: 1000, maxTurns: 10, fenAdd: [], deployers: [], agentUsers: [], deployRepo: "", trustedEmails: [] };
const iso = (t: number | undefined) => t === undefined ? undefined : new Date(t).toISOString();
const NOW = Date.UTC(2026, 11, 21, 12); // Monday 2026-12-21 12:00 UTC
const HOUR = 3_600_000;
afterEach(() => { vi.restoreAllMocks(); });

describe("schedule tool arguments", () => {
  it("accepts one run at an instant with an offset, or a repeating local time", () => {
    expect(parseSchedule({ prompt: " Check PR 12 ", at: "2026-12-22T15:00:00+01:00" }, NOW))
      .toEqual({ prompt: "Check PR 12", spec: { at: "2026-12-22T15:00:00+01:00" }, next: Date.UTC(2026, 11, 22, 14) });
    expect(parseSchedule({ prompt: "Stand-up notes", every: "weekly", time: "09:30", weekday: "Friday", timezone: "Europe/London" }, NOW))
      .toEqual({ prompt: "Stand-up notes", spec: { every: "weekly", time: "09:30", weekday: "friday", timezone: "Europe/London" }, next: Date.UTC(2026, 11, 25, 9, 30) });
  });

  it("explains what is wrong instead of asking the owner", () => {
    const error = (input: Record<string, unknown>) => (parseSchedule(input, NOW) as { error: string }).error;
    expect(error({ at: "2026-12-22T15:00:00Z" })).toMatch(/prompt is required/);
    expect(error({ prompt: "x".repeat(2501), at: "2026-12-22T15:00:00Z" })).toMatch(/over 2500 characters/);
    expect(error({ prompt: "x" })).toMatch(/either at/);
    expect(error({ prompt: "x", at: "2026-12-22T15:00:00Z", every: "daily", time: "09:00", timezone: "UTC" })).toMatch(/either at/);
    expect(error({ prompt: "x", at: "tomorrow 3pm" })).toMatch(/ISO 8601/);
    expect(error({ prompt: "x", at: "2026-12-22T15:00:00" })).toMatch(/UTC offset/); // no offset: whose 3pm?
    expect(error({ prompt: "x", at: "2026-12-21T11:59:00Z" })).toMatch(/in the past/);
    expect(error({ prompt: "x", every: "hourly", time: "09:00", timezone: "UTC" })).toMatch(/daily, weekdays or weekly/);
    expect(error({ prompt: "x", every: "daily", time: "9am", timezone: "UTC" })).toMatch(/HH:MM/);
    expect(error({ prompt: "x", every: "daily", time: "09:00", timezone: "Mars/Olympus" })).toMatch(/IANA/);
    expect(error({ prompt: "x", every: "daily", time: "09:00" })).toMatch(/IANA/);
    expect(error({ prompt: "x", every: "weekly", time: "09:00", timezone: "UTC" })).toMatch(/weekday/);
  });
});

describe("next run", () => {
  const daily: Spec = { every: "daily", time: "09:00", timezone: "Europe/London" };
  it("is the next local time strictly after now, following the zone's clock changes", () => {
    expect(iso(nextRun(daily, Date.UTC(2026, 11, 21, 8)))).toBe("2026-12-21T09:00:00.000Z");
    expect(iso(nextRun(daily, Date.UTC(2026, 11, 21, 9)))).toBe("2026-12-22T09:00:00.000Z");
    expect(iso(nextRun(daily, Date.UTC(2026, 6, 1, 7)))).toBe("2026-07-01T08:00:00.000Z"); // BST
    expect(iso(nextRun(daily, Date.UTC(2027, 2, 27, 12)))).toBe("2027-03-28T08:00:00.000Z"); // the day BST starts
    expect(iso(nextRun({ every: "daily", time: "18:00", timezone: "America/Los_Angeles" }, NOW))).toBe("2026-12-22T02:00:00.000Z");
  });
  it("keeps to weekdays or one weekday, by the zone's calendar", () => {
    const friday = Date.UTC(2026, 11, 25, 10);
    expect(iso(nextRun({ ...daily, every: "weekdays" }, friday))).toBe("2026-12-28T09:00:00.000Z");
    expect(iso(nextRun({ ...daily, every: "weekly", weekday: "friday" }, friday))).toBe("2027-01-01T09:00:00.000Z");
    // Sunday 23:30 UTC is already Monday morning in Tokyo.
    expect(iso(nextRun({ every: "weekly", time: "09:00", weekday: "monday", timezone: "Asia/Tokyo" }, Date.UTC(2026, 11, 20, 23, 30)))).toBe("2026-12-21T00:00:00.000Z");
  });
  it("gives a one-off its instant until it has passed", () => {
    const once: Spec = { at: "2026-12-22T15:00:00Z" };
    expect(iso(nextRun(once, NOW))).toBe("2026-12-22T15:00:00.000Z");
    expect(nextRun(once, Date.UTC(2026, 11, 22, 15))).toBeUndefined();
    expect(describeSpec({ ...daily, every: "weekly", weekday: "friday" })).toBe("every Friday at 09:00 (Europe/London)");
  });
});

describe("approving a schedule", () => {
  function setup() {
    const calls: { method: string; body: any }[] = [];
    const slack = { call: vi.fn(async (method: string, body: any) => { calls.push({ method, body }); return { ts: "5.5" }; }) };
    const store = new Store(":memory:");
    const run = new ThreadRun({ slack, store, config, approver: {}, signIn: {} } as any, store.claim("C1:1.0", "C1", "1.0", "U1"), () => {});
    const ask = (tool_input: Record<string, unknown>, permission_mode = "schedule") =>
      (run as any).ask({ run_id: "r", tool_name: SCHEDULE_TOOL, tool_input, permission_mode }) as Promise<any>;
    const click = async (allow: boolean, by = "U1") => {
      await new Promise(r => setTimeout(r, 5));
      const prompt = calls.find(c => c.method === "chat.postMessage")!;
      return run.decide(prompt.body.blocks.at(-1).elements[0].value, by, allow);
    };
    return { calls, store, ask, click };
  }
  const at = new Date(Date.now() + 2 * HOUR).toISOString();

  it("shows the owner the whole prompt and saves the task when they allow it", async () => {
    const { calls, store, ask, click } = setup();
    const asked = ask({ prompt: "Check that PR 12 merged and say so here.", at });
    expect(await click(true, "U2")).toBe(false); // only the owner
    expect(await click(true)).toBe(true);
    const decision = await asked;
    const [task] = store.schedules("C1");
    expect(task).toMatchObject({ key: "C1:1.0", owner: "U1", prompt: "Check that PR 12 merged and say so here.", spec: JSON.stringify({ at }), next_at: Date.parse(at) });
    expect(decision).toEqual({ behavior: "allow", updatedInput: { id: task.id, at, prompt: task.prompt, next_run: at } });
    const blocks = calls[0].body.blocks;
    expect(blocks[0].text.text).toMatch(/<@U1>, Claude wants to schedule a task for <!date\^\d+\^.*in this thread, on your Claude account/);
    expect(blocks[1].elements[0].elements[0].text).toBe(task.prompt);
    expect(calls.at(-1)).toMatchObject({ method: "chat.update", body: { text: expect.stringContaining(`Scheduled task #${task.id}`) } });
  });

  it("saves nothing when the owner declines or the arguments are wrong", async () => {
    const { calls, store, ask, click } = setup();
    const asked = ask({ prompt: "Weekly digest", every: "weekly", time: "09:00", weekday: "monday", timezone: "Europe/London" });
    await click(false);
    expect((await asked).behavior).toBe("deny");
    expect(calls[0].body.blocks[0].text.text).toContain("*every Monday at 09:00 (Europe/London)*");
    expect(calls[0].body.blocks[0].text.text).toContain("in a new thread in this channel each time");
    const posts = calls.length;
    expect(await ask({ prompt: "x", at: "2020-01-01T00:00:00Z" })).toEqual({ behavior: "deny", message: "at is in the past." });
    expect(calls).toHaveLength(posts);
    expect(store.schedules("C1")).toEqual([]);
  });

  it("lets auto mode's own prompt about the tool through, since the tool then asks itself", async () => {
    const { calls, store, ask } = setup();
    expect(await ask({ prompt: "x", at }, "auto")).toEqual({ behavior: "allow" });
    expect(calls).toEqual([]);
    expect(store.schedules("C1")).toEqual([]);
  });
});

describe("polling for due tasks", () => {
  function setup(extra: Partial<Config> = {}) {
    const posts: { channel: string; text: string; thread?: string }[] = [];
    const slack = { call: vi.fn(async () => ({ ts: "0" })),
      post: vi.fn(async (channel: string, text: string, thread?: string) => { posts.push({ channel, text, thread }); return { ts: `9.${posts.length}` }; }) } as any;
    const store = new Store(":memory:");
    const bot = new Bot(slack, { ...config, ...extra }, store, new Approver("/tmp/unused.sock"), "UBOT", "/tmp/home");
    const sends: [string, string, string][] = [];
    (bot as any).run = (key: string) => ({ send: async (text: string, from: string) => { sends.push([key, text, from]); } });
    const signedIn = vi.spyOn(bot.signIn, "signedIn").mockReturnValue(true);
    vi.spyOn(bot.signIn, "check").mockResolvedValue({ loggedIn: false } as any);
    store.claim("C1:1.0", "C1", "1.0", "U1");
    const add = (spec: Spec, next_at: number, prompt = "Check PR 12") => store.addSchedule({ key: "C1:1.0", channel: "C1", owner: "U1", prompt, spec: JSON.stringify(spec), next_at });
    return { bot, store, posts, sends, add, signedIn };
  }
  const once: Spec = { at: "2026-12-21T11:58:00Z" }, daily: Spec = { every: "daily", time: "09:00", timezone: "Europe/London" };

  it("continues the thread a one-off was set up in, once", async () => {
    const { bot, store, posts, sends, add } = setup();
    const id = add(once, Date.parse(once.at));
    add({ at: "2026-12-21T12:01:00Z" }, NOW + 60_000); // not due yet
    await bot.pollSchedules(NOW);
    await bot.pollSchedules(NOW + 59_999);
    expect(posts).toEqual([{ channel: "C1", text: expect.stringContaining(`Scheduled task #${id}, approved by <@U1>, is due`), thread: "1.0" }]);
    expect(sends).toHaveLength(1);
    expect(sends[0][0]).toBe("C1:1.0");
    expect(sends[0][1]).toMatch(/^Scheduled task #1 \(set up earlier in this thread\).*planned for 2026-12-21T11:58:00.000Z[\s\S]*\n\nCheck PR 12$/);
    expect(sends[0][2]).toBe("U1");
    expect(store.schedules("C1").map(t => t.id)).toEqual([2]);
  });

  it("starts a repeating task in a new thread owned by its owner, and runs a late one once", async () => {
    const { bot, store, posts, sends, add } = setup();
    const id = add(daily, Date.UTC(2026, 11, 19, 9)); // due two days ago at first sight, but see below
    store.advanceSchedule(id, Date.UTC(2026, 11, 19, 9), Date.UTC(2026, 11, 21, 9)); // due three hours ago
    await bot.pollSchedules(NOW);
    expect(posts).toEqual([{ channel: "C1", text: expect.stringMatching(/Scheduled task #1, every day at 09:00 \(Europe\/London\), on <@U1>'s Claude account[\s\S]*>Check PR 12/), thread: undefined }]);
    expect(store.thread("C1:9.1")?.owner).toBe("U1");
    expect(sends.map(s => s[0])).toEqual(["C1:9.1"]);
    expect(iso(store.schedules("C1")[0].next_at)).toBe("2026-12-22T09:00:00.000Z");
    await bot.pollSchedules(NOW + 300_000);
    expect(sends).toHaveLength(1);
  });

  it("skips a task that is more than 12 hours late and warns the whole channel", async () => {
    const { bot, store, posts, sends, add } = setup();
    add(once, NOW - GIVE_UP_MS - 1, "Send the <!here> reminder");
    add(daily, Date.UTC(2026, 11, 20, 9)); // 27 hours late
    add({ at: "2026-12-21T00:00:00Z" }, NOW - GIVE_UP_MS); // exactly 12 hours late still runs
    await bot.pollSchedules(NOW);
    expect(sends.map(s => s[1].slice(0, 17))).toEqual(["Scheduled task #3"]);
    const warnings = posts.filter(p => p.text.startsWith("<!channel>")).sort((a, b) => a.text.localeCompare(b.text));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ channel: "C1", thread: undefined });
    expect(warnings[0].text).toMatch(/Scheduled task #1, set up by <@U1>, was skipped due to an error: it was due .* and still hadn't started 12 hours later\. It won't run again/);
    expect(warnings[0].text).not.toContain("<!here>"); // the prompt can't ping anyone
    expect(warnings[1].text).toMatch(/Scheduled task #2.*Its next run is <!date/);
    expect(store.schedules("C1").map(t => [t.id, iso(t.next_at)])).toEqual([[2, "2026-12-22T09:00:00.000Z"]]);
  });

  it("keeps trying a task that can't start, says why once, and names the reason when it gives up", async () => {
    const { bot, store, posts, sends, add, signedIn } = setup();
    signedIn.mockReturnValue(false);
    add(once, NOW);
    await bot.pollSchedules(NOW);
    await bot.pollSchedules(NOW + 300_000);
    expect(sends).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ thread: "1.0", text: expect.stringMatching(/Scheduled task #1 couldn't start: <@U1> isn't signed in.*every 5 minutes.*12 hours/) });
    expect(store.schedules("C1")[0].last_error).toContain("isn't signed in");
    await bot.pollSchedules(NOW + GIVE_UP_MS + 300_000);
    expect(posts.at(-1)!.text).toMatch(/^<!channel> .*skipped due to an error.*\(<@U1> isn't signed in to Claude Code/);
    expect(store.schedules("C1")).toEqual([]);

    add(once, NOW); // signing in before the 12 hours are up lets it run
    await bot.pollSchedules(NOW);
    signedIn.mockReturnValue(true);
    await bot.pollSchedules(NOW + HOUR);
    expect(sends).toHaveLength(1);
  });

  it("leaves due tasks for after a deploy's restart", async () => {
    const { bot, store, sends, add } = setup();
    vi.spyOn(Date, "now").mockReturnValue(NOW); // resume() polls at Date.now(); keep the task on time whatever today is
    add(once, NOW);
    (bot as any).draining = true;
    await bot.pollSchedules(NOW);
    expect(sends).toEqual([]);
    expect(store.schedules("C1")).toHaveLength(1);
    await bot.resume();
    await new Promise(r => setTimeout(r, 10));
    expect(sends).toHaveLength(1);
  });

  it("lists a channel's tasks and lets their owner cancel them", async () => {
    const { bot, store, posts, add } = setup();
    expect(parseCommand("/schedules")).toEqual({ name: "schedules" });
    expect(parseCommand("/unschedule #12")).toEqual({ name: "unschedule", id: 12 });
    expect(parseCommand("/unschedule")).toEqual({ name: "unschedule" });
    add(daily, NOW + HOUR);
    store.claim("C1:2.0", "C1", "2.0", "U2");
    const say = async (key: string, text: string) => { await (bot as any).command(key, parseCommand(text), "C1", key.split(":")[1]); return posts.at(-1)!.text; };
    expect(await say("C1:1.0", "/schedules")).toMatch(/#1: every day at 09:00 \(Europe\/London\), next <!date.*by <@U1>\n>Check PR 12/);
    expect(await say("C1:2.0", "/unschedule 1")).toMatch(/Only <@U1> can cancel #1/);
    expect(await say("C1:1.0", "/unschedule 7")).toMatch(/No scheduled task with that number/);
    expect(await say("C1:1.0", "/unschedule 1")).toBe("Cancelled scheduled task #1.");
    expect(await say("C1:1.0", "/schedules")).toMatch(/No scheduled tasks/);
  });
});
