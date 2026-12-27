// One Slack thread = one fen container running `claude -p` in stream-json mode on the thread owner's account, in
// the shared workspace (CLAUDE.md there gives the context that a system prompt otherwise would). The
// process stays up between turns (messages are streamed in) and stops after `idleMs`; the next message resumes the
// session in a new container. Permission prompts arrive through the approver and become Allow/Deny buttons.
import { randomUUID } from "node:crypto";
import { Cli, Tally, interrupted, user, type CliMessage } from "./cli";
import { LiveLog, argSummary, toolName } from "./live";
import { Slack, SlackError, safeAnswer } from "../shared/slack";
import { markdownChunks, parseLive, summaryView, workingView, type LiveSnapshot } from "./transcript";
import { INTERRUPTED, stopBlocks } from "./conversation";
import { withErrorText } from "./run-errors";
import { signInMessage } from "./account";
import type { Config } from "./config";
import type { Store, ThreadRow } from "./store";
import { fenArgs, newRunId } from "./fen";
import type { Approver, Decision, PermissionRequest } from "./approver";
import type { SignIn } from "./signin";
import { commitWorkspace } from "./workspace";
import { extractImages } from "./images";
import { SCHEDULE_TOOL, describe, nextRun, parseSchedule, slackDate } from "./schedule";

// Every message names its Slack author, so Claude can attribute preferences and corrections (e.g. in shared memory).
export function labelMessage(text: string, from: string, owner: string): string {
  return from === owner ? `Message from <@${from}> (thread owner):\n${text}` : `Message from <@${from}> (approved by <@${owner}>):\n${text}`;
}

interface Deps { slack: Slack; config: Config; store: Store; approver: Approver; signIn: SignIn }
const LIVE_EVERY_MS = 2500;
// Claude Code ends a turn (emits a result) while background subagents or commands still run, then starts a new turn
// by itself when they finish. The Slack turn stays open meanwhile, with its Stop button, for at most this long.
const BACKGROUND_WAIT_MS = 30 * 60_000;
type Result = Extract<CliMessage, { type: "result" }>;

export class ThreadRun {
  private cli?: Cli;
  private runId?: string;
  private tally = new Tally();
  private busy = false;           // a turn is in progress
  private startedAt = 0;
  private working?: { ts: string; key?: string; at: number };
  private snapshot?: LiveSnapshot;
  private stopToken = randomUUID();
  private idle?: ReturnType<typeof setTimeout>;
  private approvals = new Map<string, (decision: Decision) => void>();
  private background = 0;          // background tasks running in the CLI (subagents, background Bash)
  private waiting?: { result: Result; timer: ReturnType<typeof setTimeout> }; // turn held open for background tasks
  private stopRequested = false;
  constructor(private deps: Deps, private row: ThreadRow, private onExit: () => void) {}

  get owner() { return this.row.owner; }
  get running() { return !!this.cli; }
  // A turn is in progress or still posting its answer and committing the workspace.
  get active() { return this.busy || this.finishing; }
  private finishing = false;

  // A message for this thread (already authorised: the owner, or someone the owner approved).
  async send(text: string, from: string): Promise<void> {
    clearTimeout(this.idle);
    if (!this.cli) await this.start();
    const line = labelMessage(text, from, this.row.owner);
    this.cli!.send(this.busy ? user(line, randomUUID()) : user(line));
    if (!this.busy) await this.beginTurn();
  }

  private async start() {
    const { config, store } = this.deps;
    const workspace = config.work;
    this.runId = newRunId(); this.background = 0;
    const claude = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
      "--model", this.row.model ?? config.model, "--max-turns", String(config.maxTurns),
      ...(this.row.session ? ["--resume", this.row.session] : [])];
    this.deps.approver.register(this.runId, request => this.ask(request));
    this.cli = new Cli("sudo", fenArgs({ account: this.row.owner, workspace, runId: this.runId, approver: config.approver, add: config.fenAdd }, claude), { cwd: workspace, env: process.env });
    console.info(JSON.stringify({ event: "agi_run_started", key: this.row.key, user: this.row.owner, runId: this.runId, resumed: !!this.row.session }));
    const cli = this.cli;
    void this.consume(cli);
    void cli.exited.then(code => {
      console.info(JSON.stringify({ event: "agi_run_exited", key: this.row.key, runId: this.runId, code }));
      this.deps.approver.unregister(this.runId!);
      for (const resolve of this.approvals.values()) resolve({ behavior: "deny", message: "The run ended." });
      this.approvals.clear();
      if (this.cli === cli) this.cli = undefined;
      if (this.busy) void this.finishTurn(undefined, "Claude Code stopped unexpectedly. Send your message again to retry.");
      this.onExit();
    });
  }

  private async beginTurn() {
    this.busy = true; this.startedAt = Date.now(); this.tally = new Tally(); this.snapshot = undefined; this.stopToken = randomUUID();
    this.stopRequested = false;
    const { slack } = this.deps;
    const posted = await slack.call<{ ts: string }>("chat.postMessage", { channel: this.row.channel, thread_ts: this.row.ts, text: "Working…",
      blocks: stopBlocks(this.stopToken) }).catch(() => undefined);
    this.working = posted ? { ts: posted.ts, at: 0 } : undefined;
  }

  private async consume(cli: Cli) {
    const live = new LiveLog(body => this.render(body), 1000);
    for await (const message of cli.messages()) {
      // Claude started a turn on its own (a background task finished after the Slack turn closed): show it and its Stop.
      if (message.type === "assistant" && !message.parent_tool_use_id && !this.busy && !this.finishing) { clearTimeout(this.idle); await this.beginTurn(); }
      live.record(message);
      this.tally.observe(message);
      if (message.type === "system" && message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) this.background = message.tasks.length;
      if (message.type === "system" && message.subtype === "init" && message.session_id && message.session_id !== this.row.session) {
        this.row.session = message.session_id; this.deps.store.setSession(this.row.key, message.session_id);
      }
      if (message.type === "result") {
        await live.flush();
        if (message.session_id) { this.row.session = message.session_id; this.deps.store.setSession(this.row.key, message.session_id); }
        if (this.busy && this.background > 0 && !interrupted(message)) await this.hold(message);
        else await this.finishTurn(message);
      }
    }
  }

  private async render(body: string) {
    const snapshot = parseLive(body);
    if (!snapshot || !this.working || !this.busy) return;
    this.snapshot = snapshot;
    const now = Date.now();
    if (now - this.working.at < LIVE_EVERY_MS) return;
    const view = workingView(snapshot, { elapsedMs: now - this.startedAt, paused: this.approvals.size > 0 });
    if (view.key === this.working.key) return;
    this.working.at = now; this.working.key = view.key;
    await this.deps.slack.call("chat.update", { channel: this.row.channel, ts: this.working.ts, text: view.text,
      blocks: [...view.blocks, ...stopBlocks(this.stopToken, "Reply here to add to this request.")] }).catch(() => {});
  }

  // The turn's result came while background tasks still run: post what Claude said so far and keep the turn (and its
  // Stop button) open; Claude continues by itself when they finish. A later result replaces this one.
  private async hold(result: Result) {
    if (this.waiting) clearTimeout(this.waiting.timer);
    const timer = setTimeout(() => void this.finishTurn(undefined, `Background tasks are still running after ${BACKGROUND_WAIT_MS / 60_000} minutes, so I've stopped waiting here. Claude will post when they finish.`), BACKGROUND_WAIT_MS);
    timer.unref?.();
    const posted = this.waiting?.result.result;
    this.waiting = { result, timer };
    const text = result.subtype === "success" ? result.result?.trim() : undefined;
    if (text && text !== posted?.trim())
      for (const chunk of markdownChunks(safeAnswer(text))) await this.deps.slack.postMarkdown(this.row.channel, chunk, this.row.ts).catch(() => {});
    console.info(JSON.stringify({ event: "agi_turn_waiting", key: this.row.key, runId: this.runId, background: this.background }));
  }

  private async finishTurn(result: Result | undefined, failure?: string) {
    if (this.waiting) { clearTimeout(this.waiting.timer); this.waiting = undefined; }
    if (!this.busy) return;
    this.busy = false; this.finishing = true;
    try { await this.finish(result, failure); } finally { this.finishing = false; }
  }

  private async finish(result: Result | undefined, failure?: string) {
    const { slack } = this.deps;
    const error = this.tally.error;
    if (this.working) {
      const todos = this.snapshot?.todos.length ? { done: this.snapshot.todos.filter(t => t.status === "completed").length, total: this.snapshot.todos.length } : undefined;
      const summary = summaryView(this.snapshot?.tools ?? 0, Date.now() - this.startedAt, todos);
      await slack.call("chat.update", { channel: this.row.channel, ts: this.working.ts, ...summary }).catch(() => {});
      this.working = undefined;
    }
    let text = failure ?? (result?.subtype === "success" && !error ? result.result ?? "" : withErrorText(result?.result ?? "", error));
    if ((result && interrupted(result)) || (this.stopRequested && !result?.result && result?.subtype !== "success")) text = INTERRUPTED;
    if (error?.kind === "auth") {
      this.deps.signIn.forget(this.row.owner);
      await slack.call("chat.postEphemeral", { channel: this.row.channel, user: this.row.owner, thread_ts: this.row.ts, ...signInMessage("expired") }).catch(() => {});
    }
    const { text: answer, images } = await extractImages(text, this.deps.config.work).catch(() => ({ text, images: [] }));
    const logFailure = (event: string) => (error: unknown) => console.error(JSON.stringify({ event, code: error instanceof SlackError ? error.code : "unknown" }));
    if (answer || !images.length)
      for (const chunk of markdownChunks(safeAnswer(answer || "(no answer)")))
        await slack.postMarkdown(this.row.channel, chunk, this.row.ts).catch(logFailure("agi_post_failed"));
    if (images.length) {
      const uploaded = await slack.uploadFiles(this.row.channel, this.row.ts, images).then(() => true, error => { logFailure("agi_upload_failed")(error); return false; });
      if (!uploaded) await slack.post(this.row.channel, `I couldn't attach ${images.length === 1 ? "the image" : `the ${images.length} images`}: ${images.map(image => `\`${image.filename}\``).join(", ")}. They're in the workspace.`, this.row.ts).catch(() => {});
    }
    const commit = await commitWorkspace(this.deps.config.work, `turn: ${this.row.channel}/${this.row.ts} by ${this.row.owner}`,
      `Slack thread ${this.row.channel}/${this.row.ts}, run ${this.runId}, session ${this.row.session ?? "-"}.`);
    console.info(JSON.stringify({ event: "agi_turn_finished", key: this.row.key, runId: this.runId, ok: !error && !failure, errorKind: error?.kind,
      turns: result?.num_turns, costUsd: result?.total_cost_usd, durationMs: Date.now() - this.startedAt, commit }));
    this.idle = setTimeout(() => this.close(), this.deps.config.idleMs);
  }

  // Stop button or /stop: interrupt the turn but keep the session (Claude Code's Esc).
  async stop(token?: string): Promise<boolean> {
    if (!this.cli || !this.busy || (token && token !== this.stopToken)) return false;
    for (const resolve of this.approvals.values()) resolve({ behavior: "deny", message: "Stopped by the requester.", interrupt: true });
    this.stopRequested = true;
    const waiting = !!this.waiting; // no model turn is running, so the interrupt (which also ends background tasks) yields no result
    const queued = await this.cli.interrupt();
    if (queued) this.cli.kill();
    else if (waiting) await this.finishTurn(undefined, INTERRUPTED);
    return true;
  }
  close() { clearTimeout(this.idle); this.cli?.close(); }

  // ---- Permission prompts → Slack buttons (only the thread owner can answer) ----

  private async ask(request: PermissionRequest): Promise<Decision> {
    // Auto mode may first ask about calling the schedule tool at all. That goes through: the tool then sends its own
    // request (permission_mode "schedule"), and that one is the owner's decision.
    if (request.tool_name === SCHEDULE_TOOL) return request.permission_mode === "schedule" ? this.askSchedule(request) : { behavior: "allow" };
    const name = toolName(request.tool_name);
    const summary = argSummary(request.tool_name, request.tool_input ?? {});
    const detail = JSON.stringify(request.tool_input ?? {}, null, 2);
    console.info(JSON.stringify({ event: "agi_approval_requested", key: this.row.key, runId: this.runId, tool: request.tool_name }));
    const { decision, posted } = await this.confirm(`Approve ${name}?`, [
      { type: "section", text: { type: "mrkdwn", text: `<@${this.row.owner}>, Claude wants to use *${name}*${summary ? `: \`${summary.replace(/`/g, "'")}\`` : ""}` } },
      preformatted(detail),
    ]);
    const verdict = decision.behavior === "allow" ? `:white_check_mark: Allowed *${name}*` : `:no_entry_sign: Denied *${name}*`;
    await this.deps.slack.call("chat.update", { channel: this.row.channel, ts: posted.ts, text: verdict, blocks: [{ type: "section", text: { type: "mrkdwn", text: verdict + (summary ? `: \`${summary.replace(/`/g, "'")}\`` : "") } }] }).catch(() => {});
    console.info(JSON.stringify({ event: "agi_approval_decided", key: this.row.key, runId: this.runId, tool: request.tool_name, behavior: decision.behavior }));
    return decision;
  }

  // Posts `blocks` with Allow/Deny buttons and waits for the owner's click, for 50 minutes at most.
  private async confirm(text: string, blocks: unknown[]): Promise<{ decision: Decision; posted: { ts: string } }> {
    const id = randomUUID();
    const posted = await this.deps.slack.call<{ ts: string }>("chat.postMessage", { channel: this.row.channel, thread_ts: this.row.ts, text, blocks: [...blocks,
      { type: "actions", elements: [
        { type: "button", action_id: "agi_allow", style: "primary", text: { type: "plain_text", text: "Allow" }, value: id },
        { type: "button", action_id: "agi_deny", style: "danger", text: { type: "plain_text", text: "Deny" }, value: id },
      ] }] });
    const decision = await new Promise<Decision>(resolve => {
      this.approvals.set(id, resolve);
      setTimeout(() => resolve({ behavior: "deny", message: "No answer in Slack within 50 minutes." }), 50 * 60_000).unref();
    });
    this.approvals.delete(id);
    return { decision, posted };
  }

  // Claude's `schedule` tool (schedule.ts). Allow saves the task for the bot's poll to start; the saved task is the
  // tool's result (updatedInput), which is how fen's MCP knows it was scheduled.
  private async askSchedule(request: PermissionRequest): Promise<Decision> {
    const parsed = parseSchedule(request.tool_input ?? {});
    if ("error" in parsed) return { behavior: "deny", message: parsed.error }; // fen's tool reports it as "Not scheduled: …"
    const { prompt, spec } = parsed, { row } = this, once = "at" in spec;
    console.info(JSON.stringify({ event: "agi_schedule_requested", key: row.key, runId: this.runId, schedule: describe(spec) }));
    const { decision, posted } = await this.confirm("Approve this scheduled task?", [
      { type: "section", text: { type: "mrkdwn", text: `<@${row.owner}>, Claude wants to schedule a task ${once ? `for ${slackDate(parsed.next)}` : `*${describe(spec)}*, first on ${slackDate(parsed.next)}`}. `
        + `It will run ${once ? "in this thread" : "in a new thread in this channel each time"}, on your Claude account, with this prompt:` } },
      preformatted(prompt),
    ]);
    let note = ":no_entry_sign: Not scheduled.", answer = decision;
    if (decision.behavior === "allow") {
      const next_at = nextRun(spec, Date.now()) ?? parsed.next; // a one-off whose time passed while it waited starts at the next poll
      const id = this.deps.store.addSchedule({ key: row.key, channel: row.channel, owner: row.owner, prompt, spec: JSON.stringify(spec), next_at });
      note = `:alarm_clock: Scheduled task #${id}: ${once ? "" : `${describe(spec)}, next `}${slackDate(next_at)}. \`/schedules\` lists this channel's tasks; \`/unschedule ${id}\` cancels this one.`;
      answer = { behavior: "allow", updatedInput: { id, ...spec, prompt, next_run: new Date(next_at).toISOString() } };
    }
    await this.deps.slack.call("chat.update", { channel: row.channel, ts: posted.ts, text: note, blocks: [{ type: "section", text: { type: "mrkdwn", text: note } }] }).catch(() => {});
    console.info(JSON.stringify({ event: "agi_schedule_decided", key: row.key, runId: this.runId, behavior: decision.behavior }));
    return answer;
  }

  // A click on Allow/Deny. Returns false when it isn't the owner or the prompt is gone.
  decide(id: string, by: string, allow: boolean): boolean {
    const resolve = by === this.row.owner ? this.approvals.get(id) : undefined;
    if (!resolve) return false;
    resolve(allow ? { behavior: "allow" } : { behavior: "deny", message: "The requester declined this in Slack. Don't retry it unchanged; continue another way or ask them." });
    return true;
  }
  hasApproval(id: string) { return this.approvals.has(id); }
}

const preformatted = (text: string) =>
  ({ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: text.length > 2800 ? text.slice(0, 2800) + "\n…" : text }] }] });
