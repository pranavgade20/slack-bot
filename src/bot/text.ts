// Model- or CLI-influenced strings in logs render literally: no Slack mentions, no secrets, bounded.
export function safeText(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim()
    .replace(/\b(sk-ant-[\w-]+|xox[abposr]-[\w-]+|xapp-[\w-]+|gh[pousr]_\w+|github_pat_\w+|AKIA[0-9A-Z]{16})/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/<(?=[@!#])/g, "‹");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
