// Daily dream (workspace-seed/.claude/skills/dream): every day at 06:00 UK time the bot starts a Slack thread that runs
// the dream skill on AGI_DREAM_ACCOUNT's Claude account. The result is one revertable workspace commit.

import { zoneOffset } from "./schedule";

// Milliseconds London is ahead of UTC at instant t (0 in winter, 1 h in summer).
export const londonOffset = (t: number) => zoneOffset("Europe/London", t);

// The next instant strictly after `now` when it is `hour`:00 in London.
export function nextLondon(hour: number, now = Date.now()): number {
  for (let days = 0; days < 3; days++) {
    const local = new Date(now + londonOffset(now) + days * 86_400_000);
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour);
    const at = guess - londonOffset(guess - londonOffset(guess));
    if (at > now) return at;
  }
  throw new Error("unreachable");
}

export const londonDate = (t = Date.now()) => new Date(t + londonOffset(t)).toISOString().slice(0, 10);

export function scheduleDaily(hour: number, task: () => Promise<void>, log = console): void {
  const arm = () => {
    const at = nextLondon(hour);
    log.info(JSON.stringify({ event: "agi_dream_scheduled", at: new Date(at).toISOString() }));
    setTimeout(() => { void task().catch(error => log.error(JSON.stringify({ event: "agi_dream_failed", error: String(error).slice(0, 200) }))).finally(arm); },
      Math.min(at - Date.now(), 2 ** 31 - 1));
  };
  arm();
}
