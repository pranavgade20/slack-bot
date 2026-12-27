// The approver socket for `fen run --auto --approver` (fen docs/events-and-control.md#permission-approver). fen sends one
// JSON line per permission prompt; the thread that owns the run asks its owner in Slack and the answer goes back.
import { createServer, type Server } from "node:net";
import { chmod, rm } from "node:fs/promises";

// permission_mode: Claude's mode for its own prompts ("auto"); "mcp_confirmation" and "schedule" for requests fen's gateway and MCP make.
export interface PermissionRequest { run_id: string; account?: string; tool_name: string; tool_input: Record<string, unknown>; mcp_server?: unknown; permission_mode?: string }
export interface Decision { behavior: "allow" | "deny"; message?: string; interrupt?: boolean; updatedInput?: Record<string, unknown> }
export type Asker = (request: PermissionRequest) => Promise<Decision>;

export class Approver {
  private askers = new Map<string, Asker>();
  private server?: Server;
  constructor(private path: string) {}

  register(runId: string, asker: Asker) { this.askers.set(runId, asker); }
  unregister(runId: string) { this.askers.delete(runId); }

  async listen(): Promise<void> {
    await rm(this.path, { force: true });
    this.server = createServer(connection => {
      let buffer = "";
      connection.setEncoding("utf8");
      connection.on("data", chunk => {
        buffer += chunk;
        if (buffer.length > 2_000_000) { connection.destroy(); return; }
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        connection.pause();
        void this.answer(buffer.slice(0, end)).then(decision => connection.end(JSON.stringify(decision) + "\n"));
      });
      connection.on("error", () => {});
    });
    await new Promise<void>(resolve => this.server!.listen(this.path, resolve));
    await chmod(this.path, 0o600); // fen requires the operator's own socket
  }

  private async answer(line: string): Promise<Decision> {
    let request: PermissionRequest;
    try { request = JSON.parse(line); } catch { return { behavior: "deny", message: "Malformed permission request" }; }
    const asker = typeof request?.run_id === "string" ? this.askers.get(request.run_id) : undefined;
    if (!asker || typeof request.tool_name !== "string") return { behavior: "deny", message: "No Slack thread is waiting on this run." };
    try { return await asker(request); }
    catch (error) { return { behavior: "deny", message: `Couldn't ask in Slack: ${String(error).slice(0, 120)}` }; }
  }
}
