// Turn failures, classified by Tally (cli.ts) from structured CLI fields.
export type RunError = { kind: "auth" | "rate_limit" | "usage_limit" | "max_turns" | "budget" | "api" | "crash"; code?: string; resetsAt?: number; retryable: boolean };

// The runner's text for a failed turn; the host swaps it for errorText, keeping answers from earlier turns.
export const LIMIT_TEXT = "I couldn't finish within this request's limits. Please narrow the question and try again.";

// Claude Tag style: name the cause and the next step. Kinds come from cli.ts (structured CLI fields only).
export function errorText(error: RunError): string {
  const resets = typeof error.resetsAt === "number" && error.resetsAt > Date.now()
    ? new Date(error.resetsAt).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " UTC" : undefined;
  switch (error.kind) {
    case "auth": return error.code === "account_on_hold"
      ? "Your Claude account is on hold, so I can't run on it. Check your account at claude.ai, then mention me to retry."
      : "Your Claude Code sign-in expired. Use **Sign in** in the AGI Bot Home tab, then mention me to retry.";
    case "rate_limit": return resets ? `You've hit your Claude plan limit; it resets at ${resets}. Mention me after that.`
      : "You've hit your Claude plan's rate limit. Wait a few minutes, then mention me to retry.";
    case "usage_limit": return "Your Claude plan's included usage is used up. Add usage credits at claude.ai or wait for your limit to reset, then mention me to retry.";
    case "max_turns": return "I reached this request's step limit before finishing. Reply `continue` to pick up where I left off, or ask a narrower question.";
    case "budget": return "I reached this request's cost limit before finishing. Reply `continue` to keep going, or ask a narrower question.";
    case "api": return error.code === "model_not_found" ? "The model for this thread isn't available on your Claude plan. Choose another with `/model sonnet`, then mention me."
      : error.retryable ? "Claude's API had a temporary problem. Mention me to retry in a minute."
      : "Claude rejected this request. Try `/clear` to start a fresh session, then mention me again.";
    default: return "Claude Code stopped unexpectedly. Mention me to retry; if it keeps happening, ask an administrator to check the bot.";
  }
}

export function withErrorText(text: string, error: RunError | undefined): string {
  if (!error || typeof error.kind !== "string") return text;
  return (text.endsWith(LIMIT_TEXT) ? text.slice(0, -LIMIT_TEXT.length) : "") + errorText(error);
}
