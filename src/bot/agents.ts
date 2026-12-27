// Codex and Antigravity threads (`/codex`, `/agy`). Each turn is one `fen run <tool>` process that resumes the thread's
// session. They run on the single Codex/Antigravity login on the VM (fen's --account is Claude-only), so only
// AGI_AGENT_USERS can switch a thread to them.
// - Codex: `codex exec --json`, one prompt and a JSON answer, without approvals (the container is the boundary).
// - Antigravity: `fen run --auto antigravity acp`, which keeps Antigravity's own permission prompts; each one
//   (session/request_permission) becomes a button per option it offers (allow once, always allow, reject) for the owner.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { Slack, SlackError, safeAnswer } from "../shared/slack";
import { markdownChunks, summaryView } from "./transcript";
import { stopBlocks } from "./conversation";
import { labelMessage } from "./thread";
import { commitWorkspace } from "./workspace";
import { extractImages } from "./images";
import { fenArgs, newRunId, type FenTool } from "./fen";
import { AcpClient, type PermissionOutcome, type PermissionRequestParams } from "./acp";
import type { Config } from "./config";
import type { Store, ThreadRow } from "./store";

export type AgentTool = Exclude<FenTool, "claude">;
export const AGENT_NAMES: Record<AgentTool, string> = { codex: "Codex", antigravity: "Antigravity" };
export const isAgent = (value: string | null | undefined): value is AgentTool => value === "codex" || value === "antigravity";

const TURN_MS = 60 * 60_000; // a turn that runs longer than this is stopped

// Sent at the start of a session: Codex and Antigravity don't read CLAUDE.md on their own.
export function preamble(tool: AgentTool): string {
  return `You are AGI Bot, answering in a Slack thread through ${AGENT_NAMES[tool]} instead of Claude Code. Before anything else, ` +
    "read /workspace/CLAUDE.md and follow it: it describes this shared workspace and its rules, which apply to you too. " +
    "Only your final message is posted to the thread, as Markdown, so keep it concise. " +
    (tool === "antigravity"
      ? "Your permission prompts go to the thread owner as Slack buttons; a rejection is final for that action, so don't retry it unchanged.\n\n"
      : "There are no Allow/Deny prompts in this mode, so ask in your answer before doing anything hard to undo or outward-facing.\n\n");
}

// The command after `fen run <tool>`. Codex reads the prompt from stdin (`-`). Antigravity runs its ACP server; the
// session and prompt go over the protocol.
export function agentCommand(tool: AgentTool, session: string | null, prompt: string): { args: string[]; stdin?: string } {
  if (tool === "codex") return { args: ["exec", "--json", "--skip-git-repo-check", ...(session ? ["resume", session] : []), "-"], stdin: prompt };
  return { args: ["acp"] };
}

export interface AgentOutcome { answer?: string; error?: string; session?: string; steps: number }

// Folds Codex's stdout (JSON Lines events: thread.started, item.completed, turn.failed, error) into an outcome.
export class AgentOutput {
  outcome: AgentOutcome = { steps: 0 };
  constructor(private tool: AgentTool) {}

  line(text: string) {
    let event: any;
    try { event = JSON.parse(text); } catch { return; }
    if (event?.type === "thread.started" && typeof event.thread_id === "string") this.outcome.session = event.thread_id;
    else if (event?.type === "item.completed" && event.item) {
      if (event.item.type === "agent_message" && typeof event.item.text === "string") this.outcome.answer = event.item.text;
      else if (event.item.type !== "reasoning") this.outcome.steps++;
    } else if (event?.type === "turn.failed") this.outcome.error = String(event.error?.message ?? "the turn failed");
    else if (event?.type === "error" && typeof event.message === "string") this.outcome.error = event.message;
  }

  finish(): AgentOutcome {
    return this.outcome;
  }
}

// Folds ACP session/update notifications into an outcome. The answer is the agent's text after its last tool call,
// like Claude's final message.
export class AcpOutput {
  outcome: AgentOutcome = { steps: 0 };
  private text = "";
  private afterTool = false;

  update(params: any) {
    const update = params?.update;
    if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      if (this.afterTool) { this.text = ""; this.afterTool = false; }
      this.text += update.content.text;
    } else if (update?.sessionUpdate === "tool_call") { this.outcome.steps++; this.afterTool = true; }
  }

  finish(stopReason?: string): AgentOutcome {
    const answer = this.text.trim();
    if (answer) this.outcome.answer = answer;
    if (stopReason && stopReason !== "end_turn" && stopReason !== "cancelled") this.outcome.error = `stopped: ${stopReason}`;
    return this.outcome;
  }
}

// A permission prompt as Slack buttons, one per option Antigravity offers; only the thread owner can answer.
export function permissionBlocks(owner: string, agent: string, promptId: string, params: PermissionRequestParams) {
  const call = params.toolCall ?? {};
  const title = call.title || call.kind || "a tool";
  const raw = call.rawInput === undefined ? "" : JSON.stringify(call.rawInput, null, 2);
  return [
    { type: "section", text: { type: "mrkdwn", text: `<@${owner}>, ${agent} asks for permission: *${title.replace(/[*`]/g, "'").slice(0, 300)}*` } },
    ...(raw && raw !== "{}" ? [{ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: raw.length > 2800 ? raw.slice(0, 2800) + "\n…" : raw }] }] }] : []),
    { type: "actions", elements: params.options.slice(0, 5).map((option, index) => ({
      type: "button", action_id: `agi_option_${index}`, text: { type: "plain_text", text: option.name.slice(0, 75) || option.kind },
      ...(option.kind.startsWith("allow") ? (option.kind === "allow_once" ? { style: "primary" } : {}) : { style: "danger" }),
      value: `${promptId}:${index}` })) },
  ];
}

interface Deps { slack: Slack; config: Config; store: Store }

export class AgentRun {
  private child?: ChildProcessWithoutNullStreams;
  private queue: { text: string; from: string }[] = [];
  private finishing = false;
  private stopped = false;
  private stopToken = randomUUID();
  private cancel?: () => void; // ACP: asks Antigravity to end the turn
  private prompts = new Map<string, { options: PermissionRequestParams["options"]; resolve: (outcome: PermissionOutcome) => void }>();
  constructor(private deps: Deps, private row: ThreadRow, readonly tool: AgentTool, private onExit: () => void) {}

  get owner() { return this.row.owner; }
  get running() { return !!this.child; }
  get active() { return !!this.child || this.finishing; }
  // Claude's Allow/Deny buttons; Antigravity's prompts use their own option buttons (pick).
  hasApproval(_id: string) { return false; }
  decide(_id: string, _by: string, _allow: boolean) { return false; }
  hasPrompt(id: string) { return this.prompts.has(id); }

  // A click on one of a permission prompt's option buttons. Returns false when it isn't the owner or the prompt is gone.
  pick(id: string, index: number, by: string): boolean {
    const prompt = by === this.row.owner ? this.prompts.get(id) : undefined;
    const option = prompt?.options[index];
    if (!prompt || !option) return false;
    prompt.resolve({ outcome: "selected", optionId: option.optionId });
    return true;
  }

  // Messages sent during a turn are answered together in the next one.
  async send(text: string, from: string): Promise<void> {
    this.queue.push({ text, from });
    if (!this.active) await this.turn();
  }

  async stop(token?: string): Promise<boolean> {
    if (!this.child || (token && token !== this.stopToken)) return false;
    this.stopped = true; this.queue = [];
    this.cancelPrompts();
    const child = this.child;
    if (this.cancel) { this.cancel(); setTimeout(() => child.kill("SIGTERM"), 10_000).unref(); }
    else child.kill("SIGTERM");
    return true;
  }
  close() { void this.stop(); }

  private cancelPrompts() {
    for (const prompt of this.prompts.values()) prompt.resolve({ outcome: "cancelled" });
    this.prompts.clear();
  }

  private async ask(params: PermissionRequestParams): Promise<PermissionOutcome> {
    if (!Array.isArray(params?.options) || !params.options.length) return { outcome: "cancelled" };
    const id = randomUUID(), name = AGENT_NAMES[this.tool], { slack } = this.deps;
    const posted = await slack.call<{ ts: string }>("chat.postMessage", { channel: this.row.channel, thread_ts: this.row.ts,
      text: `${name} asks for permission`, blocks: permissionBlocks(this.row.owner, name, id, params) });
    console.info(JSON.stringify({ event: "agi_approval_requested", key: this.row.key, tool: this.tool, kind: params.toolCall?.kind }));
    const outcome = await new Promise<PermissionOutcome>(resolve => {
      this.prompts.set(id, { options: params.options, resolve });
      setTimeout(() => resolve({ outcome: "cancelled" }), 50 * 60_000).unref();
    });
    this.prompts.delete(id);
    const chosen = outcome.outcome === "selected" ? params.options.find(o => o.optionId === outcome.optionId) : undefined;
    const title = (params.toolCall?.title || params.toolCall?.kind || "a tool").replace(/[*`]/g, "'").slice(0, 300);
    const verdict = chosen ? `${chosen.kind.startsWith("allow") ? ":white_check_mark:" : ":no_entry_sign:"} ${chosen.name}: *${title}*`
      : `:no_entry_sign: No answer: *${title}*`;
    await slack.call("chat.update", { channel: this.row.channel, ts: posted.ts, text: verdict, blocks: [{ type: "section", text: { type: "mrkdwn", text: verdict } }] }).catch(() => {});
    console.info(JSON.stringify({ event: "agi_approval_decided", key: this.row.key, tool: this.tool, kind: chosen?.kind ?? "cancelled" }));
    return outcome;
  }

  // Antigravity over ACP: resume (or start) the session, send the prompt, answer permission prompts until the turn ends.
  private async acpTurn(child: ChildProcessWithoutNullStreams, row: ThreadRow, body: string): Promise<AgentOutcome> {
    let output = new AcpOutput();
    const acp = new AcpClient(child.stdin, child.stdout, { update: params => output.update(params), permission: params => this.ask(params) });
    try {
      const init = await acp.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      let session = row.agent_session;
      if (session) {
        const resume = !!init?.agentCapabilities?.sessionCapabilities?.resume;
        await acp.request(resume ? "session/resume" : "session/load", { sessionId: session, cwd: "/workspace", mcpServers: [] }).catch(() => { session = null; });
      }
      const fresh = !session;
      if (!session) session = String((await acp.request("session/new", { cwd: "/workspace", mcpServers: [] }))?.sessionId ?? "");
      if (!session) throw new Error("no session id");
      output = new AcpOutput(); // ignore history replayed by session/load
      output.outcome.session = session;
      const sessionId = session;
      this.cancel = () => acp.notify("session/cancel", { sessionId });
      if (this.stopped) this.cancel();
      const result = await acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: (fresh ? preamble(this.tool) : "") + body }] });
      return output.finish(result?.stopReason);
    } catch (error) {
      const outcome = output.finish();
      outcome.error = error instanceof Error ? error.message : String(error);
      return outcome;
    } finally {
      this.cancel = undefined;
      this.cancelPrompts();
      child.stdin.end();
      setTimeout(() => child.kill("SIGTERM"), 5_000).unref();
    }
  }

  private async turn() {
    const messages = this.queue.splice(0);
    if (!messages.length) return this.onExit();
    const { slack, config, store } = this.deps;
    const row = store.thread(this.row.key) ?? this.row;
    const body = messages.map(m => labelMessage(m.text, m.from, row.owner)).join("\n\n");
    const prompt = (row.agent_session ? "" : preamble(this.tool)) + body;
    const runId = newRunId(), started = Date.now();
    this.stopped = false; this.stopToken = randomUUID();
    const name = AGENT_NAMES[this.tool];
    const working = await slack.call<{ ts: string }>("chat.postMessage", { channel: row.channel, thread_ts: row.ts, text: `Working (${name})…`,
      blocks: stopBlocks(this.stopToken, `Working with ${name}… replies are answered after this turn.`) }).catch(() => undefined);
    const { args, stdin } = agentCommand(this.tool, row.agent_session, prompt);
    const acp = this.tool === "antigravity";
    console.info(JSON.stringify({ event: "agi_run_started", key: row.key, user: row.owner, runId, tool: this.tool, resumed: !!row.agent_session }));
    const child = spawn("sudo", fenArgs({ tool: this.tool, workspace: config.work, runId, auto: acp, add: config.fenAdd }, args),
      { cwd: config.work, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr.resume();
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => { this.stopped = true; this.cancelPrompts(); child.kill("SIGTERM"); }, TURN_MS);
    const closed = new Promise<number | null>(resolve => { child.once("close", resolve); child.once("error", () => resolve(null)); });
    let outcome: AgentOutcome;
    if (acp) outcome = await this.acpTurn(child, row, body);
    else {
      child.stdin.end(stdin ?? "");
      const output = new AgentOutput(this.tool);
      const lines = (async () => { for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) output.line(line); })();
      await closed; await lines.catch(() => {});
      outcome = output.finish();
    }
    const code = await closed;
    clearTimeout(timer);
    this.child = undefined; this.finishing = true;
    try {
      if (outcome.session && outcome.session !== row.agent_session) store.setAgentSession(row.key, outcome.session);
      if (working) await slack.call("chat.update", { channel: row.channel, ts: working.ts, ...summaryView(outcome.steps, Date.now() - started) }).catch(() => {});
      const text = this.stopped ? `Stopped. Reply in this thread to continue the ${name} session.`
        : outcome.answer && !outcome.error ? outcome.answer
        : outcome.answer ? `${outcome.answer}\n\n_${name} reported an error: ${outcome.error}_`
        : `${name} didn't answer${outcome.error ? `: ${outcome.error}` : ` (exit code ${code})`}. If it isn't signed in on the VM, run \`fen run ${this.tool}\` there once. \`/claude\` switches this thread back to Claude.`;
      const { text: answer, images } = await extractImages(text, config.work).catch(() => ({ text, images: [] }));
      const logFailure = (event: string) => (error: unknown) => console.error(JSON.stringify({ event, code: error instanceof SlackError ? error.code : "unknown" }));
      if (answer || !images.length)
        for (const chunk of markdownChunks(safeAnswer(answer || "(no answer)")))
          await slack.postMarkdown(row.channel, chunk, row.ts).catch(logFailure("agi_post_failed"));
      if (images.length) await slack.uploadFiles(row.channel, row.ts, images).catch(logFailure("agi_upload_failed"));
      const commit = await commitWorkspace(config.work, `turn: ${row.channel}/${row.ts} by ${row.owner}`,
        `Slack thread ${row.channel}/${row.ts}, ${this.tool} run ${runId}, session ${outcome.session ?? row.agent_session ?? "-"}.`);
      console.info(JSON.stringify({ event: "agi_turn_finished", key: row.key, runId, tool: this.tool, ok: !!outcome.answer && !outcome.error && !this.stopped,
        code, steps: outcome.steps, durationMs: Date.now() - started, commit }));
    } finally { this.finishing = false; }
    await this.turn();
  }
}
