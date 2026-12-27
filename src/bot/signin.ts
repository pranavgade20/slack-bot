// Slack sign-in on the Home tab: `claude auth login` runs in a fen container on the user's own account; the Home tab
// shows the link it prints and Enter code opens a modal whose code goes to that same prompt. Never logged or stored.
import { Slack } from "../shared/slack";
import { authSummary, homeView, type AuthSummary } from "./account";
import { LOGIN_SESSION_MS, authorizeUrl, codeView, messageView } from "./login";
import { safeText } from "./text";
import { output, startFen, startFenTty } from "./fen";

const END: Record<string, string> = {
  signed_in: "You're signed in. Mention AGI Bot in an allowed channel to start.",
  timeout: "This sign-in expired. Press Sign in on AGI Bot's Home tab to start again.",
  exited: "That didn't sign you in (the code may be wrong, or from an older link). Press Sign in on AGI Bot's Home tab to start again.",
  failed: "Couldn't start Claude Code. Press Sign in on AGI Bot's Home tab to try again.",
  replaced: "This sign-in was replaced by a newer one.",
};

interface Session { url?: string; view?: string; submit(code: string): Promise<void>; end(reason: string): Promise<void> }

export class SignIn {
  private sessions = new Map<string, Session>();
  private status = new Map<string, AuthSummary>();
  constructor(private slack: Slack, private workspace: string) {}

  // `claude auth status` in a throwaway container on the user's account (exit 0 = signed in).
  async check(user: string): Promise<AuthSummary> {
    const result = await output(startFen({ account: user, workspace: this.workspace }, ["auth", "status"]));
    const summary = authSummary(result.code, result.stdout);
    this.status.set(user, summary);
    return summary;
  }
  signedIn(user: string): boolean | undefined { return this.status.get(user)?.loggedIn; }
  forget(user: string) { this.status.set(user, { loggedIn: false, checkedAt: Date.now() }); }

  async publishHome(user: string, notice?: string, refresh = true): Promise<void> {
    if (refresh && !this.sessions.has(user)) await this.check(user).catch(() => undefined);
    const session = this.sessions.get(user);
    await this.slack.call("views.publish", { user_id: user, view: homeView(this.status.get(user), notice, session && { url: session.url }) });
  }

  async start(user: string): Promise<void> {
    await this.sessions.get(user)?.end("replaced");
    let ended = false, submitted = "", after = "";
    const child = startFenTty({ account: user, workspace: this.workspace }, ["auth", "login", "--claudeai"]);
    const timer = setTimeout(() => void end("timeout"), LOGIN_SESSION_MS);
    const end = async (reason: string) => {
      if (ended) return;
      ended = true; clearTimeout(timer);
      if (this.sessions.get(user) === session) this.sessions.delete(user);
      child.kill("SIGTERM");
      console.info(JSON.stringify({ event: "agi_sign_in", user, outcome: reason }));
      if (reason === "exited" && submitted) console.info(JSON.stringify({ event: "agi_sign_in_cli_output",
        output: safeText(after.split(submitted).join("[code]").replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[A-Za-z]/g, ""), 600) }));
      const text = END[reason] ?? END.exited;
      if (session.view) await this.slack.call("views.update", { view_id: session.view, view: messageView(text) }).catch(() => {});
      if (reason !== "replaced") await this.publishHome(user, text).catch(() => {});
    };
    const session: Session = {
      end,
      submit: async code => {
        if (ended) return;
        submitted = code; after = "";
        child.stdin.write(`${code}\r`);
        for (let i = 0; i < 30 && !ended; i++) {
          await new Promise(resolve => setTimeout(resolve, 3000));
          if (ended) return;
          if ((await this.check(user).catch(() => undefined))?.loggedIn) { await end("signed_in"); return; }
        }
        await end("exited");
      },
    };
    this.sessions.set(user, session);
    await this.publishHome(user, undefined, false);
    let text = "";
    child.stdout.on("data", chunk => {
      if (submitted) { after = (after + chunk).slice(-4000); return; }
      if (session.url || text.length > 100_000) return;
      text += chunk;
      const url = authorizeUrl(text);
      if (url) { session.url = url; console.info(JSON.stringify({ event: "agi_sign_in", user, outcome: "started" })); void this.publishHome(user, undefined, false).catch(() => {}); }
    });
    child.on("close", () => void (async () => {
      const status = await this.check(user).catch(() => undefined);
      await end(status?.loggedIn ? "signed_in" : session.url ? "exited" : "failed");
    })());
  }

  async openCodeEntry(user: string, triggerId: string): Promise<void> {
    await this.slack.call("views.open", { trigger_id: triggerId, view: this.sessions.get(user)?.url ? codeView() : messageView(END.timeout) });
  }
  async submit(user: string, viewId: string, code: string): Promise<void> {
    const session = this.sessions.get(user);
    if (!session?.url) { await this.slack.call("views.update", { view_id: viewId, view: messageView(END.timeout) }).catch(() => {}); return; }
    session.view = viewId;
    await session.submit(code.trim());
  }

  // `claude auth logout` for this account; channel workspaces and shared memory are untouched.
  async signOut(user: string): Promise<void> {
    await this.sessions.get(user)?.end("replaced");
    await output(startFen({ account: user, workspace: this.workspace }, ["auth", "logout"])).catch(() => undefined);
    this.forget(user);
    await this.publishHome(user, "Signed out.");
  }
}
