// Starting Claude Code through Fen on the host: one container per thread, on the Slack
// user's own Claude account (`--account`), in auto permission mode with the bot as approver (`--auto --approver`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";

export const SLACK_USER = /^[UW][A-Z0-9]{1,20}$/;

// fen's run-id format (scripts/fen.py RUN_ID); the bot chooses it so approver requests map back to a thread.
export function newRunId(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}-${randomBytes(4).toString("hex")}`;
}

// `account` (a Slack user ID) selects that person's own Claude login; fen supports it for claude only, so codex and
// antigravity runs use the single login on the VM.
export type FenTool = "claude" | "codex" | "antigravity";
// `auto` without `approver`: Antigravity keeps its own permission prompts (answered over ACP); Claude uses `approver`.
export interface FenRun { account?: string; workspace: string; runId?: string; approver?: string; auto?: boolean; add?: string[]; tool?: FenTool }

export function fenArgs(run: FenRun, command: string[]): string[] {
  const tool = run.tool ?? "claude";
  if (tool === "claude" ? !SLACK_USER.test(run.account ?? "") : run.account !== undefined || run.approver) throw new Error("Invalid account");
  return ["-n", "fen", "run", "--foreground", ...(run.account ? ["--account", run.account] : []), "--workspace", run.workspace,
    ...(run.runId ? ["--run-id", run.runId] : []), ...(run.approver ? ["--auto", "--approver", run.approver] : run.auto ? ["--auto"] : []),
    ...(run.add ?? []).flatMap(capability => ["--add", capability]), tool, ...command];
}

export function startFen(run: FenRun, claude: string[]): ChildProcessWithoutNullStreams {
  return spawn("sudo", fenArgs(run, claude), { stdio: ["pipe", "pipe", "pipe"] });
}

// A pseudo-terminal (util-linux `script`) for interactive commands such as `claude auth login`. A wide terminal keeps
// the sign-in link on one line. Arguments are fixed or validated, so the shell string holds no user input.
export function startFenTty(run: FenRun, claude: string[]): ChildProcessWithoutNullStreams {
  const command = ["sudo", ...fenArgs(run, claude)].map(arg => /^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`).join(" ");
  return spawn("script", ["-qfec", `stty cols 1000 rows 40; exec ${command}`, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
}

export async function output(child: ChildProcessWithoutNullStreams, limit = 1_000_000): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  child.stdout.on("data", chunk => { if (stdout.length < limit) stdout += chunk; });
  child.stderr.resume();
  const code = await new Promise<number>(resolve => child.on("close", code => resolve(code ?? 1)));
  return { code, stdout };
}
