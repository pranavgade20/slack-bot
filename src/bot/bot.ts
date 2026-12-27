// Slack events → threads. A thread belongs to whoever started it and runs on their Claude account. Others' messages
// in it wait for the owner's 👍 (this message) or 🚀 (this and every later message from that person in the thread), unless
// their Slack email is in AGI_TRUSTED_EMAILS. Sign-in lives on the Home tab (signin.ts).
import { Slack } from "../shared/slack";
import { HELP, MODELS, parseCommand } from "./conversation";
import { SIGN_IN, SIGN_OUT } from "./account";
import { ENTER_CODE, OPEN_CLAUDE, SIGN_IN_CALLBACK, checkingView, validCode } from "./login";
import { allowedUser, type Config } from "./config";
import type { ScheduleRow, Store } from "./store";
import { SLACK_USER } from "./fen";
import { Approver } from "./approver";
import { SignIn } from "./signin";
import { ThreadRun } from "./thread";
import { AGENT_NAMES, AgentRun, isAgent } from "./agents";
import type { Envelope } from "./socket-mode";
import { londonDate } from "./dream";
import { GIVE_UP_MS, POLL_MS, describe, nextRun, slackDate, type Spec } from "./schedule";
import { safeText } from "./text";
import { HEALTH_MS, UserError, parseTarget, type Deployer, type Release } from "./deploy";

const APPROVE = new Set(["+1", "thumbsup"]);
const ALWAYS = "rocket";
// Public, so a missed ephemeral prompt doesn't leave people wondering why nothing happened.
const SIGNED_OUT_REPLY = "Please sign in first: open AGI Bot's *Home* tab in Slack (click AGI Bot in the sidebar, then *Home*) and press *Sign in to Claude Code* with your own Claude account. Then mention me again.";
const DRAIN_MS = 30 * 60_000; // a deploy waits this long for running tasks, then gives up
const short = (sha?: string) => sha ? sha.slice(0, 7) : "a hand-deployed build";
type Run = ThreadRun | AgentRun;
const MAX_RUNS = 6; // ~3 GB per agent + browser on the 20 GB VM

export class Bot {
  private runs = new Map<string, Run>();
  private deploying?: { channel: string; thread: string; cancelled: boolean };
  private draining = false;
  // Ends the process so systemd starts the newly linked release (main.ts closes the Slack connection first).
  restart: () => void = () => process.exit(0);
  readonly signIn: SignIn;
  constructor(private slack: Slack, private config: Config, private store: Store, private approver: Approver, private botUser: string, homeWorkspace: string, private deployer?: Deployer) {
    this.signIn = new SignIn(slack, homeWorkspace);
  }

  handle(envelope: Envelope): unknown {
    if (envelope.type === "events_api") {
      const { event, event_id } = envelope.payload ?? {};
      if (event && typeof event_id === "string" && this.store.firstSeen(event_id)) void this.event(event).catch(error => log("agi_event_failed", { type: event.type, error: String(error).slice(0, 200) }));
      return;
    }
    if (envelope.type === "interactive") return this.interactive(envelope.payload);
  }

  // ---- Events ----

  private async event(event: any) {
    if (event.type === "app_home_opened" && event.tab === "home" && this.person(event.user)) return this.signIn.publishHome(event.user);
    if (event.type === "reaction_added") return this.reaction(event);
    if (event.type !== "app_mention" && !(event.type === "message" && !event.subtype && event.thread_ts)) return;
    if (!this.person(event.user) || event.bot_id || !this.config.allowedChannels.includes(event.channel)) return;
    const mention = `<@${this.botUser}>`;
    // A mention also arrives as a message event; handle it once, as app_mention.
    if (event.type === "message" && String(event.text ?? "").includes(mention)) return;
    const ts = event.thread_ts ?? event.ts, key = `${event.channel}:${ts}`;
    const text = String(event.text ?? "").replaceAll(mention, "").trim();
    if (!text || text.length > 12_000) return;
    const known = this.store.thread(key);
    if (event.type === "message" && !known) return; // replies only count in threads someone started with the bot
    const row = known ?? this.store.claim(key, event.channel, ts, event.user);
    const command = parseCommand(text);
    const deploy = command?.name === "deploy" || command?.name === "rollback" ? command : undefined;
    // Deployers can /deploy and /rollback from any thread, not only their own.
    if (deploy && (row.owner === event.user || this.config.deployers.includes(event.user))) return this.deployCommand(deploy, event.user, event.channel, ts);
    if (row.owner !== event.user) {
      if (!this.store.isGuest(row.key, event.user) && !(await this.trusted(event.user))) return this.askOwner(row.key, row.channel, ts, row.owner, event.user, text);
      // An always-allowed guest's message goes to Claude like an approved one: no commands, runs on the owner's account.
      if (this.hold(row.key, event.user, text, event.channel, event.ts)) return;
      await this.react(event.channel, event.ts, "eyes");
      return void await this.run(row.key)?.send(text, event.user);
    }

    let message = text;
    if (command?.name === "agent") {
      if (!(await this.switchAgent(row.key, command, event.user, event.channel, ts)) || !command.prompt) return;
      message = command.prompt;
    } else if (command && command.name !== "deploy" && command.name !== "rollback") return this.command(row.key, command, event.channel, ts);
    // Codex and Antigravity threads run on the VM's own login, not the owner's Claude account.
    if (!isAgent(this.store.thread(row.key)?.agent) && this.signIn.signedIn(event.user) !== true && !(await this.signIn.check(event.user).catch(() => undefined))?.loggedIn) {
      await this.react(event.channel, event.ts, "x");
      await this.slack.post(event.channel, SIGNED_OUT_REPLY, ts);
      return;
    }
    if (this.hold(row.key, event.user, message, event.channel, event.ts)) return;
    await this.react(event.channel, event.ts, "eyes");
    await this.run(row.key)?.send(message, event.user);
  }

  // `/codex`, `/agy` or `/claude` from the thread owner. Returns whether the thread now uses that agent.
  private async switchAgent(key: string, command: { agent: "claude" | "codex" | "antigravity" }, user: string, channel: string, thread: string): Promise<boolean> {
    const target = command.agent === "claude" ? null : command.agent;
    const name = target ? AGENT_NAMES[target] : "Claude Code";
    if (target && !this.config.agentUsers.includes(user)) {
      await this.slack.post(channel, `Only ${this.config.agentUsers.length ? this.config.agentUsers.map(u => `<@${u}>`).join(", ") : "people in `AGI_AGENT_USERS`"} can use ${name} here: it runs on the VM's shared login.`, thread);
      return false;
    }
    if ((this.store.thread(key)?.agent ?? null) === target) return true;
    const run = this.runs.get(key);
    if (run?.active) {
      await this.slack.post(channel, `Something is still running in this thread. Wait for it or \`/stop\` it, then switch to ${name}.`, thread);
      return false;
    }
    run?.close(); this.runs.delete(key);
    this.store.setAgent(key, target);
    await this.slack.post(channel, target
      ? `This thread now uses ${name} (shared login on the VM, ${target === "antigravity" ? "its permission prompts come here as buttons" : "no Allow/Deny prompts"}). \`/claude\` switches back.`
      : "This thread is back on Claude Code, continuing its earlier Claude session.", thread);
    return true;
  }

  private run(key: string): Run | undefined {
    const existing = this.runs.get(key);
    if (existing) return existing;
    const row = this.store.thread(key)!;
    if (this.full()) {
      void this.slack.post(row.channel, "Too many conversations are running right now. Try again in a few minutes.", row.ts);
      return undefined;
    }
    const onExit = () => { if (this.runs.get(key) === run) this.runs.delete(key); };
    const run: Run = isAgent(row.agent) ? new AgentRun({ slack: this.slack, config: this.config, store: this.store }, row, row.agent, onExit)
      : new ThreadRun({ slack: this.slack, config: this.config, store: this.store, approver: this.approver, signIn: this.signIn }, row, onExit);
    this.runs.set(key, run);
    return run;
  }

  private full() { return [...this.runs.values()].filter(r => r.running).length >= MAX_RUNS; }

  private async askOwner(key: string, channel: string, thread: string, owner: string, from: string, text: string) {
    const posted = await this.slack.call<{ ts: string }>("chat.postMessage", { channel, thread_ts: thread,
      text: `<@${owner}>, <@${from}> wants to add their message to this thread. React with :+1: to send it to Claude, or :rocket: to also let <@${from}> add messages here without asking.` });
    this.store.addPending({ prompt_ts: posted.ts, key, user: from, text });
  }

  private async reaction(event: any) {
    const always = event.reaction === ALWAYS;
    if (!(APPROVE.has(event.reaction) || always) || event.item?.type !== "message" || typeof event.item.ts !== "string") return;
    const pending = this.store.takePending(event.item.ts);
    if (!pending) return;
    const row = this.store.thread(pending.key);
    if (!row || row.owner !== event.user) { this.store.addPending(pending); return; } // only the owner's 👍 counts
    if (always) this.store.allowGuest(row.key, pending.user);
    const note = always ? `:rocket: <@${row.owner}> added <@${pending.user}>'s message and will let their next messages in this thread through without asking.`
      : `:white_check_mark: <@${row.owner}> added <@${pending.user}>'s message.`;
    await this.slack.call("chat.update", { channel: row.channel, ts: event.item.ts, text: note }).catch(() => {});
    if (this.hold(row.key, pending.user, pending.text, row.channel, event.item.ts)) return;
    await this.run(row.key)?.send(pending.text, pending.user);
  }

  private async command(key: string, command: Exclude<NonNullable<ReturnType<typeof parseCommand>>, { name: "deploy" | "rollback" | "agent" }>, channel: string, thread: string) {
    const run = this.runs.get(key);
    let reply: string;
    if (command.name === "help") reply = HELP;
    else if (command.name === "stop") reply = await run?.stop() ? "Stopping…" : "Nothing to stop: nothing is running in this thread.";
    else if (command.name === "clear") {
      run?.close(); this.runs.delete(key); this.store.setSession(key, null); this.store.setAgentSession(key, null);
      reply = "New session: my next reply in this thread starts fresh. Channel memory is kept.";
    } else if (command.name === "schedules") reply = this.listSchedules(channel);
    else if (command.name === "unschedule") reply = this.unschedule(command.id, channel, this.store.thread(key)!.owner);
    else if (isAgent(this.store.thread(key)?.agent)) reply = "`/model` applies to Claude Code; this thread uses the Codex/Antigravity default model. `/claude` switches back.";
    else if (!command.model) reply = `This thread uses ${this.store.thread(key)?.model ?? this.config.model}. Choose with \`/model opus\`, \`sonnet\`, or \`haiku\`.`;
    else {
      this.store.setModel(key, MODELS[command.model]);
      run?.close(); this.runs.delete(key); // the next message starts a container with the new model, same session
      reply = `Model for this thread set to ${command.model} (${MODELS[command.model]}).`;
    }
    await this.slack.post(channel, reply, thread);
  }

  // ---- Buttons and modals ----

  private interactive(payload: any): unknown {
    const user = payload?.user?.id;
    if (!this.person(user)) return;
    if (payload.type === "view_submission" && payload.view?.callback_id === SIGN_IN_CALLBACK) {
      const code = payload.view?.state?.values?.code?.value?.value;
      if (!validCode(code)) return { response_action: "errors", errors: { code: "Paste the code exactly as claude.ai shows it." } };
      void this.signIn.submit(user, payload.view.id, code).catch(error => log("agi_sign_in_submit_failed", { error: String(error).slice(0, 200) }));
      return { response_action: "update", view: checkingView() };
    }
    if (payload.type !== "block_actions") return;
    const action = payload.actions?.[0];
    const later = (work: Promise<unknown>, event: string) => void work.catch(error => log(event, { error: String(error).slice(0, 200) }));
    if (action?.action_id?.startsWith("agi_option_")) { // an Antigravity permission prompt: "<prompt id>:<option index>"
      const [id, index] = String(action.value ?? "").split(":");
      const run = [...this.runs.values()].find((r): r is AgentRun => r instanceof AgentRun && r.hasPrompt(id));
      if (run && !run.pick(id, Number(index), user))
        later(this.slack.call("chat.postEphemeral", { channel: payload.channel?.id, user, thread_ts: payload.message?.thread_ts,
          text: `Only <@${run.owner}> can answer this; it's their thread.` }), "agi_ephemeral_failed");
      return;
    }
    switch (action?.action_id) {
      case SIGN_IN:
        later(this.signIn.start(user), "agi_sign_in_failed");
        if (payload.response_url) later(fetch(payload.response_url, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ replace_original: true, text: "Continue signing in on AGI Bot's Home tab." }) }), "agi_response_failed");
        return;
      case ENTER_CODE: return later(this.signIn.openCodeEntry(user, payload.trigger_id), "agi_enter_code_failed");
      case SIGN_OUT: return later(this.signIn.signOut(user), "agi_sign_out_failed");
      case OPEN_CLAUDE: return;
      case "agi_stop": // the token identifies the turn; only its owner's runs are tried
        return later(Promise.all([...this.runs.values()].filter(r => r.owner === user).map(r => r.stop(action.value))), "agi_stop_failed");
      case "agi_allow": case "agi_deny": {
        const run = [...this.runs.values()].find(r => r.hasApproval(action.value));
        if (!run?.decide(action.value, user, action.action_id === "agi_allow") && run)
          later(this.slack.call("chat.postEphemeral", { channel: payload.channel?.id, user, thread_ts: payload.message?.thread_ts,
            text: `Only <@${run.owner}> can answer this; it runs on their account.` }), "agi_ephemeral_failed");
        return;
      }
    }
  }

  // The daily dream: a new thread in the dream channel, on the dream account, running the workspace's dream skill.
  async dream(): Promise<void> {
    const dream = this.config.dream;
    if (!dream) return;
    if (this.draining) { this.store.setMeta("dream_deferred", londonDate()); return; } // runs once the bot is back
    if (!this.store.claimMeta("dream", londonDate())) return;
    const { account, channel } = dream;
    if (!(await this.signIn.check(account).catch(() => undefined))?.loggedIn) {
      await this.slack.post(channel, `:crescent_moon: Skipped today's dream: <@${account}> isn't signed in to Claude Code (AGI Bot's Home tab).`);
      return;
    }
    const posted = await this.slack.call<{ ts: string }>("chat.postMessage", { channel,
      text: `:crescent_moon: Daily dream: consolidating the shared workspace on <@${account}>'s Claude account. Any approvals will appear in this thread.` });
    const row = this.store.claim(`${channel}:${posted.ts}`, channel, posted.ts, account);
    log("agi_dream_started", { key: row.key });
    await this.run(row.key)?.send("Run the dream skill: follow /workspace/.claude/skills/dream/SKILL.md.", account);
  }

  // ---- Scheduled tasks (schedule.ts) ----

  // Starts every task that is due. Runs every POLL_MS and after a start or a deploy, so tasks that came due while the
  // bot was away still run, late. A task that can't start stays due and is tried again on each poll.
  private polling = false;
  async pollSchedules(now = Date.now()): Promise<void> {
    if (this.polling || this.draining) return; // during a deploy, due tasks wait for the restart
    this.polling = true;
    try {
      for (const task of this.store.dueSchedules(now)) await this.startSchedule(task, now).catch(error => this.scheduleFailed(task, error));
    } catch (error) { log("agi_schedule_poll_failed", { error: String(error).slice(0, 200) }); }
    finally { this.polling = false; }
  }

  private async startSchedule(task: ScheduleRow, now: number) {
    const spec = JSON.parse(task.spec) as Spec, label = `Scheduled task #${task.id}`;
    const next = nextRun(spec, now) ?? null; // none for a one-off; a repeating task doesn't make up the runs it missed
    if (now - task.next_at > GIVE_UP_MS) {
      await this.slack.post(task.channel, `<!channel> :warning: ${label}, set up by <@${task.owner}>, was skipped due to an error: it was due ${slackDate(task.next_at)} and still hadn't started ${GIVE_UP_MS / 3_600_000} hours later`
        + `${task.last_error ? ` (${task.last_error})` : ""}. ${next ? `Its next run is ${slackDate(next)}.` : "It won't run again: ask me to schedule it again if it's still needed."}\n>${safeText(task.prompt, 300)}`);
      this.store.advanceSchedule(task.id, task.next_at, next);
      return log("agi_schedule_skipped", { id: task.id, due: new Date(task.next_at).toISOString(), error: task.last_error });
    }
    // A one-off continues the thread it was set up in, with that session's context; a repeating task gets a new thread each time.
    const thread = "at" in spec ? this.store.thread(task.key) : undefined;
    if (!isAgent(thread?.agent) && this.signIn.signedIn(task.owner) !== true && !(await this.signIn.check(task.owner).catch(() => undefined))?.loggedIn)
      throw new Error(`<@${task.owner}> isn't signed in to Claude Code (AGI Bot's Home tab)`);
    if (!(thread && this.runs.has(thread.key)) && this.full()) throw new Error("too many conversations were running");
    const posted = thread ? await this.slack.post(task.channel, `:alarm_clock: ${label}, approved by <@${task.owner}>, is due.`, thread.ts)
      : await this.slack.post(task.channel, `:alarm_clock: ${label}, ${describe(spec)}, on <@${task.owner}>'s Claude account. Any approvals will appear in this thread.\n>${safeText(task.prompt, 300)}`);
    const row = thread ?? this.store.claim(`${task.channel}:${posted.ts}`, task.channel, posted.ts, task.owner);
    if (!this.store.advanceSchedule(task.id, task.next_at, next)) return; // cancelled meanwhile
    log("agi_schedule_started", { id: task.id, key: row.key, lateMs: now - task.next_at });
    const message = `${label} (${thread ? "set up earlier in this thread" : describe(spec)}), approved by <@${task.owner}>, is due: it was planned for ${new Date(task.next_at).toISOString()}. `
      + `Nobody may be watching, so don't wait for answers to questions.\n\n${task.prompt}`;
    // Not awaited: Codex and Antigravity threads resolve only when the turn ends. The run is claimed, so a failure
    // here isn't retried; say so where the answer would have gone.
    void this.run(row.key)?.send(message, task.owner).catch(error => {
      log("agi_schedule_send_failed", { id: task.id, error: String(error).slice(0, 200) });
      return this.slack.post(task.channel, `:x: ${label} couldn't start: ${safeText(String((error as Error)?.message ?? error))}.`, row.ts).catch(() => {});
    });
  }

  // The task stays due. Each new reason is posted once, in the thread the task was set up in.
  private async scheduleFailed(task: ScheduleRow, error: unknown) {
    const reason = String((error as Error)?.message ?? error).slice(0, 200);
    log("agi_schedule_failed", { id: task.id, error: reason });
    if (!this.store.setScheduleError(task.id, reason)) return;
    await this.slack.post(task.channel, `:warning: Scheduled task #${task.id} couldn't start: ${reason}. I'll try again every ${POLL_MS / 60_000} minutes; if it still hasn't started ${GIVE_UP_MS / 3_600_000} hours after it was due, I'll skip it and tell the channel.`,
      this.store.thread(task.key)?.ts).catch(() => {});
  }

  private listSchedules(channel: string): string {
    const tasks = this.store.schedules(channel);
    if (!tasks.length) return "No scheduled tasks in this channel. Ask me to schedule something and I'll propose it for your approval.";
    return ["*Scheduled tasks in this channel* (`/unschedule <number>` cancels one of yours):", ...tasks.map(task => {
      const spec = JSON.parse(task.spec) as Spec;
      return `• #${task.id}: ${"at" in spec ? "" : `${describe(spec)}, next `}${slackDate(task.next_at)}, by <@${task.owner}>${task.last_error ? " (:warning: couldn't start yet)" : ""}\n>${safeText(task.prompt, 200)}`;
    })].join("\n");
  }

  private unschedule(id: number | undefined, channel: string, user: string): string {
    const task = this.store.schedules(channel).find(t => t.id === id);
    if (!task) return "No scheduled task with that number in this channel. `/schedules` lists them.";
    if (task.owner !== user && !this.config.deployers.includes(user)) return `Only <@${task.owner}> can cancel #${task.id}: it runs on their account.`;
    this.store.removeSchedule(task.id);
    log("agi_schedule_cancelled", { id: task.id, by: user });
    return `Cancelled scheduled task #${task.id}.`;
  }

  // ---- Deploys ----

  // While a deploy waits for running tasks, messages that would start a turn are saved and replayed after the restart.
  // Messages to a thread that is mid-turn still go in, as that turn is what the deploy is waiting for.
  private hold(key: string, user: string, text: string, channel: string, ts: string): boolean {
    if (!this.draining || this.runs.get(key)?.active) return false;
    this.store.queue({ key, user, text, channel, ts });
    void this.react(channel, ts, "hourglass_flowing_sand");
    return true;
  }

  private async deployCommand(command: { name: "deploy"; arg?: string } | { name: "rollback" }, user: string, channel: string, thread: string) {
    const say = (text: string) => this.slack.post(channel, text, thread).catch(() => {});
    if (!this.config.deployers.includes(user))
      return say(this.config.deployers.length ? `Only ${this.config.deployers.map(u => `<@${u}>`).join(", ")} can deploy me.` : "Deploying from Slack isn't enabled (`AGI_DEPLOYERS`).");
    if (!this.deployer) return say("Deploying from Slack isn't set up on this server.");
    if (command.name === "deploy" && command.arg === "cancel") {
      if (!this.deploying) return say("No deploy is in progress.");
      this.deploying.cancelled = true;
      return say("Cancelling the deploy…");
    }
    if (this.deploying) return say("A deploy is already in progress; `/deploy cancel` stops it while it waits for running tasks.");
    const target = command.name === "deploy" ? parseTarget(command.arg) : undefined;
    if (target && "error" in target) return say(target.error);
    this.deploying = { channel, thread, cancelled: false };
    void this.deploy(target, user, say).finally(() => { if (!this.restarting) this.deploying = undefined; });
  }

  private restarting = false;
  private async deploy(target: ReturnType<typeof parseTarget> | undefined, user: string, say: (text: string) => Promise<unknown>) {
    const deployer = this.deployer!, state = this.deploying!;
    let release: string, label: string, sha: string | undefined;
    try {
      if (!target) { // rollback: relink the release that was live before the last deploy; no build needed
        const previous = await deployer.previous();
        if (!previous) return void await say("There's nothing to roll back to yet. Use `/deploy <commit>` or `/deploy <date>` instead.");
        release = previous.path; sha = previous.sha; label = `Rolling back to ${previous.sha ? `\`${short(previous.sha)}\`` : "the hand-deployed build"}`;
      } else {
        await say(":mag: Fetching `main`…");
        const resolved: Release = await deployer.resolve(target as Exclude<typeof target, { error: string }>);
        sha = resolved.sha;
        const current = await deployer.current();
        if (current?.sha === sha) return void await say(`Already running \`${short(sha)}\` (${resolved.subject}).`);
        await say(`:hammer_and_wrench: Building \`${short(sha)}\` — ${resolved.subject} (${resolved.date}). Installing and running the checks takes a few minutes.`);
        release = await deployer.build(sha);
        label = `Deploying \`${short(sha)}\``;
      }
      if (state.cancelled) return void await say("Deploy cancelled.");
      this.draining = true;
      const busy = () => [...this.runs.values()].filter(r => r.active).length;
      if (busy()) await say(`:hourglass_flowing_sand: ${label}: waiting for ${busy()} running task(s) to finish (up to ${DRAIN_MS / 60_000} minutes). New messages are queued and answered after the restart.`);
      const deadline = Date.now() + DRAIN_MS;
      while (busy() && !state.cancelled && Date.now() < deadline) await new Promise(r => setTimeout(r, this.pollMs));
      if (busy() || state.cancelled) {
        await this.resume();
        return void await say(state.cancelled ? "Deploy cancelled. Queued messages are being answered now."
          : `Deploy cancelled: ${busy()} task(s) were still running after ${DRAIN_MS / 60_000} minutes. Try again later, or \`/stop\` them first.`);
      }
      for (const run of this.runs.values()) run.close(); // idle containers; their sessions resume on the next message
      this.runs.clear();
      await deployer.activate(release, { sha: sha ?? "", channel: state.channel, thread: state.thread, by: user });
      this.restarting = true;
      await say(`:arrows_counterclockwise: ${label}: restarting now. I'll confirm here when I'm back; if I'm not connected within ${HEALTH_MS / 60_000} minutes, the previous version comes back on its own.`);
      log("agi_deploy_restart", { sha, by: user });
      this.restart();
    } catch (error) {
      if (this.draining) await this.resume();
      const output = (error as { output?: string }).output;
      log("agi_deploy_failed", { error: String(error).slice(0, 300) });
      await say(error instanceof UserError ? error.message
        : `:x: Deploy failed, nothing changed: ${String((error as Error).message ?? error).slice(0, 300)}${output ? `\n\`\`\`\n${output.slice(-2500)}\n\`\`\`` : ""}`);
    }
  }
  pollMs = 5000;

  // Back to normal after a deploy that didn't restart (failed or cancelled), or after starting on a new release.
  async resume() {
    this.draining = false;
    for (const q of this.store.takeQueued()) {
      void this.slack.call("reactions.remove", { channel: q.channel, timestamp: q.ts, name: "hourglass_flowing_sand" }).catch(() => {});
      await this.react(q.channel, q.ts, "eyes");
      await this.run(q.key)?.send(q.text, q.user);
    }
    if (this.store.getMeta("dream_deferred") === londonDate()) { this.store.setMeta("dream_deferred", null); void this.dream(); }
    void this.pollSchedules();
  }

  // Called once Slack is connected after a start: report how a deploy went, then catch up on queued messages.
  async started() {
    const outcome = await this.deployer?.settle().catch(error => { log("agi_deploy_settle_failed", { error: String(error).slice(0, 200) }); return undefined; });
    if (outcome) {
      const { pending } = outcome;
      const text = outcome.ok ? `:white_check_mark: Deployed \`${short(pending.sha)}\`. I'm back; queued messages are being answered now.`
        : `:warning: \`${short(pending.sha)}\` didn't connect to Slack within ${HEALTH_MS / 60_000} minutes, so I rolled back to ${pending.previousSha ? `\`${short(pending.previousSha)}\`` : "the previous build"}. Logs: \`journalctl -u agi-bot\` on the VM.`;
      await this.slack.post(pending.channel, text, pending.thread).catch(() => {});
      log("agi_deploy_settled", { sha: pending.sha, ok: outcome.ok });
    }
    await this.resume();
  }

  // Trusted by email (AGI_TRUSTED_EMAILS): looked up once per person per hour with users.info (needs users:read.email).
  private emails = new Map<string, { email: string; at: number }>();
  private async trusted(user: string): Promise<boolean> {
    if (!this.config.trustedEmails.length) return false;
    let cached = this.emails.get(user);
    if (!cached || Date.now() - cached.at > 3_600_000) {
      const info = await this.slack.call<{ user?: { deleted?: boolean; is_bot?: boolean; profile?: { email?: string } } }>("users.info", { user })
        .catch(error => { log("agi_trusted_lookup_failed", { error: String(error).slice(0, 200) }); return undefined; });
      if (!info) return false;
      const u = info.user;
      cached = { email: u && !u.deleted && !u.is_bot ? String(u.profile?.email ?? "").toLowerCase() : "", at: Date.now() };
      this.emails.set(user, cached);
    }
    return !!cached.email && this.config.trustedEmails.includes(cached.email);
  }

  private person(user: unknown): user is string { return typeof user === "string" && SLACK_USER.test(user) && allowedUser(this.config, user); }
  private react(channel: string, ts: string, name: string) { return this.slack.call("reactions.add", { channel, timestamp: ts, name }).catch(() => {}); }
}

const log = (event: string, fields: Record<string, unknown>) => console.info(JSON.stringify({ event, ...fields }));
