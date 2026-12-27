// Scheduled tasks. Claude proposes one with the `schedule` tool of fen's MCP (fen docs/events-and-control.md,
// "Scheduling through the approver"), the thread owner approves it in Slack (thread.ts) and it is saved in SQLite
// (store.ts). The bot looks for due tasks every POLL_MS (bot.ts pollSchedules) rather than arming a timer per task, so
// tasks that came due while it was down or deploying still run.

export const SCHEDULE_TOOL = "mcp__fen__schedule";
export const POLL_MS = 5 * 60_000;
// A task that still hasn't started this long after it was due is skipped, with a warning to the whole channel.
export const GIVE_UP_MS = 12 * 60 * 60_000;
export const MAX_PROMPT = 2500; // the approval message shows the whole prompt

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const EVERY = ["daily", "weekdays", "weekly"] as const;
// One run at an instant, or a local time that repeats.
export type Spec = { at: string } | { every: typeof EVERY[number]; time: string; weekday?: typeof DAYS[number]; timezone: string };

// Milliseconds `zone` is ahead of UTC at instant t.
export function zoneOffset(zone: string, t: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(t).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - t) / 60_000) * 60_000;
}

// The first run strictly after `after`; undefined for a one-off whose time has passed.
export function nextRun(spec: Spec, after: number): number | undefined {
  if ("at" in spec) { const at = Date.parse(spec.at); return at > after ? at : undefined; }
  const [hour, minute] = spec.time.split(":").map(Number);
  for (let days = 0; days < 9; days++) {
    const local = new Date(after + zoneOffset(spec.timezone, after) + days * 86_400_000);
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute);
    const day = new Date(guess).getUTCDay();
    if (spec.every === "weekdays" ? day === 0 || day === 6 : spec.every === "weekly" && DAYS[day] !== spec.weekday) continue;
    const at = guess - zoneOffset(spec.timezone, guess - zoneOffset(spec.timezone, guess));
    if (at > after) return at;
  }
}

// The schedule tool's arguments, checked before anyone is asked. An error goes back to Claude as the reason.
export function parseSchedule(input: Record<string, unknown>, now = Date.now()): { prompt: string; spec: Spec; next: number } | { error: string } {
  const text = (key: string) => typeof input[key] === "string" ? (input[key] as string).trim() : "";
  const prompt = text("prompt"), at = text("at"), every = text("every");
  if (!prompt) return { error: "prompt is required." };
  if (prompt.length > MAX_PROMPT) return { error: `prompt is over ${MAX_PROMPT} characters. Put the details in a workspace file and name it in the prompt.` };
  if (!at === !every) return { error: "give either at (one run) or every (repeating runs), not both." };
  let spec: Spec;
  if (at) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(at) || Number.isNaN(Date.parse(at)))
      return { error: "at must be an ISO 8601 date-time with a UTC offset, such as 2026-12-22T15:00:00+00:00." };
    spec = { at };
  } else {
    const time = text("time"), timezone = text("timezone"), weekday = text("weekday").toLowerCase();
    const known = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);
    if (!known(EVERY, every)) return { error: "every must be daily, weekdays or weekly." };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: "time must be HH:MM in 24-hour form, such as 09:00." };
    try { if (!timezone) throw new RangeError(); new Intl.DateTimeFormat("en-GB", { timeZone: timezone }); }
    catch { return { error: "timezone must be an IANA time zone, such as Europe/London." }; }
    if (every !== "weekly") spec = { every, time, timezone };
    else if (known(DAYS, weekday)) spec = { every, time, weekday, timezone };
    else return { error: "a weekly task needs weekday, such as monday." };
  }
  const next = nextRun(spec, now);
  return next === undefined ? { error: "at is in the past." } : { prompt, spec, next };
}

// "every weekday at 09:00 (Europe/London)"; a one-off is described by its date instead (slackDate).
export function describe(spec: Spec): string {
  if ("at" in spec) return "once";
  const day = spec.every === "daily" ? "day" : spec.every === "weekdays" ? "weekday" : spec.weekday![0].toUpperCase() + spec.weekday!.slice(1);
  return `every ${day} at ${spec.time} (${spec.timezone})`;
}

// An instant that Slack shows in each reader's own time zone.
export const slackDate = (ms: number) =>
  `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} at {time}|${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC>`;
