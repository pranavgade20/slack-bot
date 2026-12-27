// Sign-in status and the Slack surfaces around it: App Home, sign-in prompts, thread-owner notices.

export const DISCLOSURE = "You're signing your own Claude subscription into Claude Code running in your private AGI Bot container. Usage counts toward your plan.";
export const SIGN_IN = "agi_sign_in";
export const SIGN_OUT = "agi_sign_out";

// The non-secret fields of `claude auth status` JSON. Nothing else is kept or shown.
export interface AuthSummary { loggedIn: boolean; authMethod?: string; apiProvider?: string; subscriptionType?: string; email?: string; orgName?: string; checkedAt?: number }
const FIELDS = ["authMethod", "apiProvider", "subscriptionType", "email", "orgName"] as const;
export function authSummary(exitCode: number, stdout: string, now = Date.now()): AuthSummary {
  let json: Record<string, unknown> = {};
  try { const parsed = JSON.parse(stdout.slice(0, 20_000)); if (parsed && typeof parsed === "object") json = parsed; } catch { /* exit code decides */ }
  // `claude auth status` exits 0 only when signed in.
  const summary: AuthSummary = { loggedIn: exitCode === 0 && json.loggedIn !== false, checkedAt: now };
  if (summary.loggedIn) for (const field of FIELDS) if (typeof json[field] === "string" && json[field]) summary[field] = (json[field] as string).slice(0, 120);
  return summary;
}

export type Prompt = "signed_out" | "expired";
const PROMPTS: Record<Prompt, string> = {
  signed_out: "You're not signed in to Claude Code, so I didn't run this. Sign in with your own Claude account, then mention me again.",
  expired: "Your Claude sign-in expired or was revoked, so this run stopped. Sign in again, then reply in this thread to continue.",
};
// Starts sign-in (signin.ts); progress shows on the Home tab.
function button() {
  return { type: "button", action_id: SIGN_IN, style: "primary", text: { type: "plain_text", text: "Sign in to Claude Code" }, value: "sign_in" };
}
// Ephemeral, for the user only.
export function signInMessage(kind: Prompt): { text: string; blocks: unknown[] } {
  return { text: PROMPTS[kind], blocks: [
    { type: "section", text: { type: "plain_text", text: PROMPTS[kind], emoji: false } },
    { type: "actions", elements: [button()] },
    { type: "context", elements: [{ type: "plain_text", text: DISCLOSURE, emoji: false }] },
  ] };
}

export const SLACK_USER = /^[UW][A-Z0-9]{1,20}$/;
const validUser = (user: string) => SLACK_USER.test(user);
export function ownerNotice(owner: string): string {
  return `This thread runs on ${validUser(owner) ? `<@${owner}>` : "another person"}'s Claude account — start your own thread to ask me.`;
}

const PLANS: Record<string, string> = { pro: "Claude Pro", max: "Claude Max", team: "Claude Team", enterprise: "Claude Enterprise" };
function describe(status: AuthSummary): string {
  const plan = status.subscriptionType ? PLANS[status.subscriptionType] ?? status.subscriptionType : undefined;
  const account = [status.email, status.orgName].filter(Boolean).join(" · ");
  return [plan ?? (status.authMethod ? `Signed in (${status.authMethod})` : "Signed in"), account].filter(Boolean).join(" — ");
}

// A sign-in in progress: starting the container, or waiting for the code for the link `claude auth login` printed.
export interface SignInProgress { url?: string }

// App Home: status, Sign in (or the steps of one in progress) or Sign out, and how threads are billed.
export function homeView(status: AuthSummary | undefined, notice?: string, progress?: SignInProgress): { type: "home"; blocks: unknown[] } {
  const signedIn = status?.loggedIn === true;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: "Claude Code" } },
    { type: "section", text: { type: "mrkdwn", text: signedIn ? `*Signed in:* ${escape(describe(status!))}` : "*Not signed in.* Sign in with your own Claude account to use AGI Bot." } },
  ];
  if (notice) blocks.push({ type: "context", elements: [{ type: "plain_text", text: notice, emoji: false }] });
  if (signedIn) blocks.push({ type: "actions", elements: [{ type: "button", action_id: SIGN_OUT, text: { type: "plain_text", text: "Sign out" }, value: "sign_out",
    confirm: { title: { type: "plain_text", text: "Sign out?" }, text: { type: "plain_text", text: "This signs Claude Code out in your container and deletes your saved sign-in and thread sessions. Channel memory is kept." },
      confirm: { type: "plain_text", text: "Sign out" }, deny: { type: "plain_text", text: "Cancel" } } }] });
  else if (progress?.url) blocks.push(
    { type: "section", text: { type: "mrkdwn", text: "*1.* Open claude.ai, sign in with your own account and press *Authorize*." },
      accessory: { type: "button", action_id: "agi_open_claude", style: "primary", text: { type: "plain_text", text: "Open claude.ai" }, url: progress.url } },
    { type: "section", text: { type: "mrkdwn", text: "*2.* Come back here and enter the code it shows you." },
      accessory: { type: "button", action_id: "agi_enter_code", text: { type: "plain_text", text: "Enter code" }, value: "enter_code" } },
    { type: "context", elements: [{ type: "plain_text", text: "This sign-in link works for 10 minutes. Press Sign in again for a new one.", emoji: false }] },
    { type: "actions", elements: [{ ...button(), style: undefined, text: { type: "plain_text", text: "Start over" } }] });
  else if (progress) blocks.push({ type: "section", text: { type: "plain_text", text: "Starting your private Claude Code container… this tab updates in a few seconds.", emoji: false } });
  else blocks.push({ type: "actions", elements: [button()] });
  blocks.push(
    { type: "context", elements: [{ type: "plain_text", text: DISCLOSURE, emoji: false }] },
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: "Mention me in an allowed private channel to start a thread. A thread runs on the account of the person who started it; only they can steer it." } },
    { type: "context", elements: [{ type: "mrkdwn", text: signedIn ? "Wrong account? Sign out, then sign in again with the right one." : "Sign in shows a claude.ai link here; enter the code it gives you with Enter code." }] },
  );
  return { type: "home", blocks };
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
