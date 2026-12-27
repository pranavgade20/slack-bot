import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import type { RunError } from "./run-errors";

// stream-json events (documented in headless.md; same shapes as the Agent SDK's SDKMessage). Only fields we read.
export type Block = { type: string; id?: string; name?: string; input?: unknown; text?: string; tool_use_id?: string; is_error?: boolean; content?: unknown };
export type CliMessage =
  | { type: "system"; subtype: string; session_id?: string; capabilities?: string[]; model?: string; claude_code_version?: string; tasks?: unknown[] }
  | { type: "assistant"; message: { content: Block[]; model?: string }; parent_tool_use_id: string | null; session_id?: string; error?: string; user_message_uuid?: string; user_message_uuids?: string[] }
  | { type: "user"; message: { role: "user"; content: string | Block[] }; parent_tool_use_id: string | null; session_id?: string; uuid?: string }
  | { type: "rate_limit_event"; rate_limit_info: { status: string; resetsAt?: number; errorCode?: string }; session_id?: string }
  | { type: "result"; subtype: string; is_error: boolean; result?: string; session_id: string; terminal_reason?: string; total_cost_usd?: number;
      usage?: Usage; num_turns?: number; api_error_status?: number | null }
  | { type: "control_response"; response: { subtype: string; request_id: string; response?: Record<string, unknown>; error?: string } };
export type UserLine = { type: "user"; message: { role: "user"; content: string }; parent_tool_use_id: null; uuid?: string; priority?: "next" };
export type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

export function user(text: string, uuid?: string): UserLine {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...(uuid ? { uuid, priority: "next" as const } : {}) };
}

// A turn ended by an interrupt (Stop, /stop). Claude Code 2.1 reports it as error_during_execution with
// terminal_reason aborted_tools (during a tool call) or aborted_streaming (while the model was writing).
export function interrupted(result: Extract<CliMessage, { type: "result" }>): boolean {
  return result.terminal_reason === "interrupted" || /^aborted_/.test(result.terminal_reason ?? "") || /interrupt/i.test(result.subtype);
}

const AUTH = ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "cloud_credential_error"];
const ms = (t?: number) => typeof t === "number" && t > 0 ? (t < 1e12 ? t * 1000 : t) : undefined;

// Folds one turn of the event stream into its outcome. Error kinds come only from structured fields, never message text.
export class Tally {
  model?: string; cliVersion?: string; costUsd?: number; numTurns = 0;
  usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  private apiError?: string;
  private rejected?: { resetsAt?: number; credits: boolean };
  private started = false;
  error?: RunError;

  observe(message: CliMessage) {
    if (message.type === "system" && message.subtype === "init") { this.started = true; this.model = message.model; this.cliVersion = message.claude_code_version; }
    else if (message.type === "assistant" && !message.parent_tool_use_id && message.error) this.apiError = message.error;
    else if (message.type === "rate_limit_event") {
      const info = message.rate_limit_info;
      this.rejected = info?.status === "rejected" ? { resetsAt: ms(info.resetsAt), credits: info.errorCode === "credits_required" } : undefined;
    } else if (message.type === "result") {
      if (typeof message.total_cost_usd === "number") this.costUsd = message.total_cost_usd; // cumulative per session
      this.numTurns += message.num_turns ?? 0;
      for (const key of Object.keys(this.usage) as (keyof Usage)[]) this.usage[key] += message.usage?.[key] ?? 0;
      this.error = this.classify(message);
      this.apiError = undefined;
    }
  }

  private classify(result: Extract<CliMessage, { type: "result" }>): RunError | undefined {
    const code = this.apiError;
    // No init: the CLI refused to start the turn, e.g. "No conversation found" for --resume.
    if (interrupted(result) && !code) return undefined; // a stop, not a failure
    if (!this.started && result.subtype === "error_during_execution") return { kind: "crash", code: "startup", retryable: true };
    if (code && AUTH.includes(code)) return { kind: "auth", code, retryable: false };
    if (this.rejected?.credits || code === "billing_error") return { kind: "usage_limit", code: code ?? "credits_required", retryable: false };
    if (this.rejected || code === "rate_limit") return { kind: "rate_limit", ...(this.rejected?.resetsAt ? { resetsAt: this.rejected.resetsAt } : {}), retryable: true, ...(code ? { code } : {}) };
    if (result.subtype === "error_max_turns" || result.terminal_reason === "max_turns") return { kind: "max_turns", retryable: false };
    if (result.subtype === "error_max_budget_usd" || result.terminal_reason === "budget_exhausted") return { kind: "budget", retryable: false };
    if (code || result.is_error || result.subtype !== "success")
      return { kind: "api", ...(code ? { code } : {}), retryable: !code || ["overloaded", "server_error", "unknown"].includes(code) };
    return undefined;
  }
}

// One `claude -p` process speaking stream-json on stdin/stdout. stderr is dropped: it can echo provider errors.
export class Cli {
  readonly process: ChildProcessWithoutNullStreams;
  capabilities: string[] = [];
  private pending = new Map<string, (response: Record<string, unknown> | undefined) => void>();
  readonly exited: Promise<number | null>;
  constructor(bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    this.process = spawn(bin, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
    this.process.stderr.resume();
    this.process.stdin.on("error", () => {});
    this.exited = new Promise(resolve => {
      this.process.once("close", code => resolve(code));
      this.process.once("error", () => resolve(null));
    });
  }

  send(line: UserLine | Record<string, unknown>) {
    if (this.process.stdin.writable) this.process.stdin.write(`${JSON.stringify(line)}\n`);
  }
  close() { this.process.stdin.end(); }
  kill() {
    if (this.process.exitCode !== null || this.process.signalCode) return;
    this.process.kill("SIGTERM");
    setTimeout(() => this.process.kill("SIGKILL"), 5000).unref();
  }

  async *messages(): AsyncGenerator<CliMessage> {
    for await (const line of createInterface({ input: this.process.stdout, crlfDelay: Infinity })) {
      let message: CliMessage;
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.type === "control_response") {
        const resolve = this.pending.get(message.response?.request_id);
        this.pending.delete(message.response?.request_id);
        resolve?.(message.response?.subtype === "success" ? message.response.response ?? {} : undefined);
        continue;
      }
      if (message?.type === "system" && message.subtype === "init" && Array.isArray(message.capabilities)) this.capabilities = message.capabilities;
      if (message && typeof message === "object") yield message;
    }
  }

  // Interrupts the current turn. Returns whether queued messages may still run (then the caller stops the process).
  async interrupt(): Promise<boolean> {
    if (!this.capabilities.includes("interrupt_receipt_v1")) { this.process.kill("SIGINT"); return false; }
    const request_id = randomUUID();
    const receipt = new Promise<Record<string, unknown> | undefined>(resolve => {
      this.pending.set(request_id, resolve);
      setTimeout(() => { this.pending.delete(request_id); resolve(undefined); }, 5000).unref();
    });
    this.send({ type: "control_request", request_id, request: { subtype: "interrupt",
      ...(this.capabilities.includes("interrupt_cancel_queued_v1") ? { cancel_queued: true } : {}) } });
    const response = await receipt;
    return !response || (Array.isArray(response.still_queued) && response.still_queued.length > 0);
  }
}
