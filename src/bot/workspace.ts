// The shared workspace: one git repository mounted at /workspace in every thread's container (all channels). Seeded
// from workspace-seed/ the first time; afterwards it evolves on its own and git is how changes are reviewed and undone.
import { execFile } from "node:child_process";
import { cp, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const AUTHOR = { GIT_AUTHOR_NAME: "AGI Bot", GIT_AUTHOR_EMAIL: "bot@example.invalid", GIT_COMMITTER_NAME: "AGI Bot", GIT_COMMITTER_EMAIL: "bot@example.invalid" };
const git = (dir: string, ...args: string[]) => run("git", ["-C", dir, ...args], { env: { ...process.env, ...AUTHOR }, maxBuffer: 10_000_000 });

export async function ensureWorkspace(dir: string, seed: string): Promise<void> {
  if (await stat(join(dir, ".git")).then(() => true, () => false)) return;
  await mkdir(dir, { recursive: true, mode: 0o755 });
  await cp(seed, dir, { recursive: true, force: false, errorOnExist: false });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "Seed the shared AGI workspace");
}

// Commits whatever a turn left behind. Serialised so concurrent threads don't race on git's index lock.
let queue: Promise<unknown> = Promise.resolve();
export function commitWorkspace(dir: string, subject: string, body: string): Promise<string | undefined> {
  const next = queue.then(async () => {
    await git(dir, "add", "-A");
    const staged = await git(dir, "diff", "--cached", "--quiet").then(() => false, () => true);
    if (!staged) return undefined;
    await git(dir, "commit", "-q", "--no-verify", "-m", subject, "-m", body);
    return (await git(dir, "rev-parse", "--short", "HEAD")).stdout.trim();
  });
  queue = next.catch(error => console.error(JSON.stringify({ event: "agi_commit_failed", error: String(error).slice(0, 300) })));
  return next.catch(() => undefined);
}
