// Sign-in from Slack. The real `claude auth login` runs in the user's own container; the Home tab shows the
// claude.com link it prints and an Enter code button for the code it asks for. The code is written to that same
// process's prompt, which completes the sign-in itself. Bot code never logs or stores the code, and never sees a token.
// Nothing depends on a modal staying open: Slack closes modals when a link in them is opened.

export const LOGIN_SESSION_MS = 10 * 60_000; // A sign-in process lives at most this long.
export const SIGN_IN_CALLBACK = "agi_sign_in_code";
export const ENTER_CODE = "agi_enter_code";
export const OPEN_CLAUDE = "agi_open_claude";
export const CODE_LIMIT = 1000;


// The CLI prints the authorize link as an OSC 8 hyperlink and as plain text; take the first claude.com/claude.ai one.
const AUTHORIZE = /https:\/\/(?:[a-z0-9-]+\.)?claude\.(?:com|ai)\/[^\s\x07\x1b"'<>]*oauth\/authorize\?[^\s\x07\x1b"'<>]+/;
export function authorizeUrl(output: string): string | undefined {
  return AUTHORIZE.exec(output)?.[0];
}
// Pasted codes are single tokens (`<code>#<state>`); anything else is refused before reaching the CLI.
export function validCode(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0 && text.trim().length <= CODE_LIMIT && /^[\x21-\x7e]+$/.test(text.trim());
}

const modal = (blocks: unknown[], submit?: string) => ({
  type: "modal", callback_id: SIGN_IN_CALLBACK,
  title: { type: "plain_text", text: "Sign in to Claude Code" }, close: { type: "plain_text", text: submit ? "Cancel" : "Close" },
  ...(submit ? { submit: { type: "plain_text", text: submit } } : {}), blocks,
});
const note = (text: string) => ({ type: "section", text: { type: "plain_text", text, emoji: false } });

export const checkingView = () => modal([note("Signing in… The Home tab updates when it's done.")]);
export const messageView = (text: string) => modal([note(text)]);
export const codeView = () => modal([
  { type: "input", block_id: "code", label: { type: "plain_text", text: "Paste the code claude.ai shows you" },
    element: { type: "plain_text_input", action_id: "value", max_length: CODE_LIMIT, placeholder: { type: "plain_text", text: "Authentication code" } } },
  { type: "context", elements: [{ type: "plain_text", text: "The code goes straight to Claude Code in your container and is never stored.", emoji: false }] },
], "Sign in");
