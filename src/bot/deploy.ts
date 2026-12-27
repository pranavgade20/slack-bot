// Self-deploy from Slack (`/deploy`, `/rollback`). The bot runs on the VM outside any container, so it can build and
// switch its own code without giving Claude's containers SSH or deploy keys. Only commits on origin/main are deployable,
// so merging a PR stays the review step.
//
// Layout under ~/.agi/deploy: src/ (a clone of this repository), releases/<sha>.mjs (built bundles, kept for rollback),
// pending.json (a restart in progress), last.json (the release that last came up healthy, and the one before it).
// ~/.agi/bot.mjs, which systemd runs, becomes a symlink to the live release; swapping the link is the deploy.
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, readFile, readlink, rename, rm, stat, symlink, writeFile, lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { londonOffset } from "./dream";

export type Target = { kind: "main" } | { kind: "commit"; ref: string } | { kind: "date"; cutoff: number; label: string };
export interface Release { sha: string; subject: string; date: string }
export interface PendingDeploy { release: string; sha: string; previous?: string; previousSha?: string; channel: string; thread: string; by: string; at: number; rolledBack?: boolean }

export const HEALTH_MS = 2 * 60_000; // the new version must reconnect to Slack within this, or the old one comes back

// Parses what follows `/deploy`: nothing (latest main), a commit hash, or a date/datetime (UK time unless it has an
// offset). A date means "the last commit on main made on or before the end of that day".
export function parseTarget(arg: string | undefined): Target | { error: string } {
  const a = (arg ?? "").trim();
  if (!a || a === "main") return { kind: "main" };
  if (/^[0-9a-f]{7,40}$/i.test(a)) return { kind: "commit", ref: a.toLowerCase() };
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{2}):(\d{2})(?::(\d{2}))?)?(z|[+-]\d{2}:?\d{2})?$/i.exec(a);
  if (!m) return { error: `I couldn't read \`${a}\`: use a commit hash, \`2026-11-20\` or \`2026-11-20 14:30\` (UK time).` };
  const [, y, mo, d, h, mi, s, zone] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || (h && (+h > 23 || +mi > 59 || +(s ?? 0) > 59))) return { error: `\`${a}\` isn't a valid date.` };
  // Inclusive cutoff: the last second of the day, or of the given minute/second.
  const wall = h ? Date.UTC(+y, +mo - 1, +d, +h, +mi, s ? +s : 59) : Date.UTC(+y, +mo - 1, +d, 23, 59, 59);
  let cutoff: number;
  if (zone) {
    const z = zone.toLowerCase() === "z" ? 0 : (zone[0] === "-" ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(-2)) * 60_000;
    cutoff = wall - z;
  } else cutoff = wall - londonOffset(wall - londonOffset(wall));
  return { kind: "date", cutoff, label: a };
}

// From `git log --first-parent --format='%H %ct %s'` (newest first): the newest commit at or before cutoff (ms).
export function pickByDate(log: string, cutoff: number): string | undefined {
  for (const line of log.split("\n")) {
    const [sha, ct] = line.split(" ");
    if (sha && Number(ct) * 1000 <= cutoff) return sha;
  }
}

type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeout?: number }) => Promise<string>;
export type Step = [string, string[]];
const BUILD: Step[] = [["npm", ["ci", "--no-audit", "--no-fund"]], ["npm", ["run", "check"]], ["npm", ["run", "build"]]];

// Build and tests get a minimal environment: never the bot's Slack tokens.
function cleanEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "SSH_AUTH_SOCK"];
  return { ...Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]])), GIT_TERMINAL_PROMPT: "0", CI: "1" };
}
const defaultExec: Exec = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { cwd: opts.cwd, env: cleanEnv(), timeout: opts.timeout ?? 120_000, maxBuffer: 50_000_000 }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(new Error(`${cmd} ${args.join(" ")} failed`), { output: `${stdout}${stderr}`.trim() }));
    else resolve(stdout);
  });
});

export class Deployer {
  readonly dir: string; readonly src: string; readonly releases: string; readonly pending: string; readonly last: string;
  constructor(private o: { data: string; repo: string; live?: string; exec?: Exec; steps?: Step[]; restartCmd?: string[]; healthMs?: number }) {
    this.dir = join(o.data, "deploy"); this.src = join(this.dir, "src"); this.releases = join(this.dir, "releases");
    this.pending = join(this.dir, "pending.json"); this.last = join(this.dir, "last.json");
  }
  get live() { return this.o.live ?? join(this.o.data, "bot.mjs"); }
  private exec(cmd: string, args: string[], timeout?: number) { return (this.o.exec ?? defaultExec)(cmd, args, { cwd: this.src, timeout }); }

  private async fetch() {
    await mkdir(this.releases, { recursive: true, mode: 0o700 });
    if (!await exists(join(this.src, ".git"))) await (this.o.exec ?? defaultExec)("git", ["clone", "-q", "--no-checkout", this.o.repo, this.src], { timeout: 300_000 });
    await this.exec("git", ["fetch", "-q", "--prune", "origin", "+refs/heads/main:refs/remotes/origin/main"], 300_000);
  }

  // Resolves a target to a commit on origin/main.
  async resolve(target: Target): Promise<Release> {
    await this.fetch();
    let sha: string | undefined;
    if (target.kind === "main") sha = (await this.exec("git", ["rev-parse", "origin/main"])).trim();
    else if (target.kind === "commit") {
      sha = (await this.exec("git", ["rev-parse", "--verify", "--quiet", `${target.ref}^{commit}`]).catch(() => "")).trim();
      if (!sha) throw new UserError(`There's no commit \`${target.ref}\` in the repository.`);
      const onMain = await this.exec("git", ["merge-base", "--is-ancestor", sha, "origin/main"]).then(() => true, () => false);
      if (!onMain) throw new UserError(`\`${target.ref}\` isn't on \`main\`. Only merged commits can be deployed.`);
    } else {
      sha = pickByDate(await this.exec("git", ["log", "--first-parent", "--format=%H %ct", "origin/main"]), target.cutoff);
      if (!sha) throw new UserError(`\`main\` has no commits on or before ${target.label}.`);
    }
    return this.describe(sha);
  }

  async describe(sha: string): Promise<Release> {
    const [full, date, ...subject] = (await this.exec("git", ["log", "-1", "--format=%H%n%cI%n%s", sha])).trim().split("\n");
    return { sha: full, date, subject: subject.join(" ") };
  }

  // Checks out, installs, runs the checks and bundles. Reuses an earlier build of the same commit.
  async build(sha: string): Promise<string> {
    const out = join(this.releases, `${sha}.mjs`);
    if (await exists(out)) return out;
    await this.exec("git", ["checkout", "-q", "--force", "--detach", sha]);
    await this.exec("git", ["clean", "-q", "-fdx", "-e", "node_modules"]);
    for (const [cmd, args] of this.o.steps ?? BUILD) await this.exec(cmd, args, 900_000);
    await copyFile(join(this.src, "dist", "bot.mjs"), `${out}.tmp`);
    await rename(`${out}.tmp`, out);
    return out;
  }

  // The release file systemd currently runs, preserving a hand-deployed bundle (manual installation) so it can be rolled back to.
  async current(): Promise<{ path: string; sha?: string } | undefined> {
    const info = await lstat(this.live).catch(() => undefined);
    if (!info) return undefined;
    if (info.isSymbolicLink()) { const path = await readlink(this.live); return { path, sha: shaOf(path) }; }
    await mkdir(this.releases, { recursive: true, mode: 0o700 });
    const path = join(this.releases, `manual-${Math.floor(info.mtimeMs)}.mjs`);
    if (!await exists(path)) await copyFile(this.live, path);
    return { path };
  }

  // The release live before the last healthy deploy, for /rollback.
  async previous(): Promise<{ path: string; sha?: string } | undefined> {
    const last = await readJson<{ previous?: string; previousSha?: string }>(this.last);
    return last?.previous && await exists(last.previous) ? { path: last.previous, sha: last.previousSha } : undefined;
  }

  // Records the restart, points systemd's bot.mjs at the release and starts the watchdog. The caller then exits.
  async activate(release: string, note: Omit<PendingDeploy, "release" | "previous" | "previousSha" | "at">): Promise<void> {
    const current = await this.current();
    const pending: PendingDeploy = { ...note, release, previous: current?.path, previousSha: current?.sha, at: Date.now() };
    await writeFile(this.pending, JSON.stringify(pending));
    await swapLink(this.live, release);
    this.watchdog();
  }

  // A detached process that outlives this one: if the new version hasn't confirmed within HEALTH_MS, it relinks the
  // previous release and restarts the service (a crash-looping bot also picks the old link up on its next restart).
  private watchdog() {
    const script = `const fs=require("fs"),cp=require("child_process");const [p,live,ms,cmd]=process.argv.slice(1);
setTimeout(()=>{let d;try{d=JSON.parse(fs.readFileSync(p,"utf8"))}catch{return}
if(d.rolledBack||!d.previous)return;fs.rmSync(live+".rb",{force:true});fs.symlinkSync(d.previous,live+".rb");fs.renameSync(live+".rb",live);
d.rolledBack=true;fs.writeFileSync(p,JSON.stringify(d));const c=JSON.parse(cmd);if(c.length)try{cp.execFileSync(c[0],c.slice(1),{stdio:"ignore"})}catch{}},+ms);`;
    const restart = this.o.restartCmd ?? ["sudo", "-n", "systemctl", "restart", "agi-bot"];
    spawn(process.execPath, ["-e", script, this.pending, this.live, String(this.o.healthMs ?? HEALTH_MS), JSON.stringify(restart)], { detached: true, stdio: "ignore" }).unref();
  }

  // On startup, once connected to Slack: the outcome of a restart this bot started, if any.
  async settle(): Promise<{ ok: boolean; pending: PendingDeploy } | undefined> {
    const pending = await readJson<PendingDeploy>(this.pending);
    if (!pending) return undefined;
    await rm(this.pending, { force: true });
    if (pending.rolledBack) return { ok: false, pending };
    const live = await readlink(this.live).catch(() => undefined);
    if (live !== pending.release) return undefined; // replaced by hand in the meantime
    await writeFile(this.last, JSON.stringify({ release: pending.release, sha: pending.sha, previous: pending.previous, previousSha: pending.previousSha }));
    return { ok: true, pending };
  }
}

export class UserError extends Error {}
const exists = (path: string) => stat(path).then(() => true, () => false);
const readJson = async <T>(path: string): Promise<T | undefined> => { try { return JSON.parse(await readFile(path, "utf8")); } catch { return undefined; } };
const shaOf = (path: string) => /^([0-9a-f]{40})\.mjs$/.exec(basename(path))?.[1];
async function swapLink(link: string, target: string) {
  await rm(`${link}.new`, { force: true });
  await symlink(target, `${link}.new`);
  await rename(`${link}.new`, link);
}
