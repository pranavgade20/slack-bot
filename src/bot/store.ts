// Durable bot state in SQLite: thread owners and sessions, deduplicated events, messages awaiting the owner's 👍, people always allowed with 🚀, scheduled tasks.
import { DatabaseSync } from "node:sqlite";

// agent: null for Claude Code, else the fen tool the thread was switched to with /codex or /agy; agent_session is that tool's session.
export interface ThreadRow { key: string; channel: string; ts: string; owner: string; session: string | null; model: string | null; agent: string | null; agent_session: string | null }
export interface QueuedRow { key: string; user: string; text: string; channel: string; ts: string }
export interface PendingRow { prompt_ts: string; key: string; user: string; text: string }
// A task the owner approved (schedule.ts). key: the thread it was set up in; spec: its Spec as JSON; next_at: when it is
// next due (ms); last_error: why its latest start failed. One-off tasks are deleted once they start or are skipped.
export interface ScheduleRow { id: number; key: string; channel: string; owner: string; prompt: string; spec: string; next_at: number; last_error: string | null }

const SCHEDULE = "id, key, channel, owner, prompt, spec, next_at, last_error";

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS threads (key TEXT PRIMARY KEY, channel TEXT NOT NULL, ts TEXT NOT NULL, owner TEXT NOT NULL, session TEXT, model TEXT, created REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS pending (prompt_ts TEXT PRIMARY KEY, key TEXT NOT NULL, user TEXT NOT NULL, text TEXT NOT NULL, created REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS queued (id INTEGER PRIMARY KEY, key TEXT NOT NULL, user TEXT NOT NULL, text TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, created REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS guests (key TEXT NOT NULL, user TEXT NOT NULL, PRIMARY KEY (key, user));
      CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, channel TEXT NOT NULL, owner TEXT NOT NULL, prompt TEXT NOT NULL, spec TEXT NOT NULL, next_at REAL NOT NULL, last_error TEXT, created REAL NOT NULL);`);
    const columns = (this.db.prepare(`PRAGMA table_info(threads)`).all() as { name: string }[]).map(c => c.name);
    for (const column of ["agent", "agent_session"]) if (!columns.includes(column)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${column} TEXT`);
  }
  // True the first time an event id is seen (Slack redelivers on reconnects).
  firstSeen(id: string): boolean {
    this.db.prepare(`DELETE FROM seen WHERE at < ?`).run(Date.now() - 86_400_000);
    return this.db.prepare(`INSERT OR IGNORE INTO seen VALUES (?, ?)`).run(id, Date.now()).changes === 1;
  }
  thread(key: string): ThreadRow | undefined { return this.db.prepare(`SELECT key, channel, ts, owner, session, model, agent, agent_session FROM threads WHERE key=?`).get(key) as ThreadRow | undefined; }
  claim(key: string, channel: string, ts: string, owner: string): ThreadRow {
    this.db.prepare(`INSERT OR IGNORE INTO threads (key, channel, ts, owner, created) VALUES (?, ?, ?, ?, ?)`).run(key, channel, ts, owner, Date.now());
    return this.thread(key)!;
  }
  setSession(key: string, session: string | null) { this.db.prepare(`UPDATE threads SET session=? WHERE key=?`).run(session, key); }
  // Switching agent starts that agent's session afresh; Claude's own session is kept for /claude.
  setAgent(key: string, agent: string | null) { this.db.prepare(`UPDATE threads SET agent=?, agent_session=NULL WHERE key=?`).run(agent, key); }
  setAgentSession(key: string, session: string | null) { this.db.prepare(`UPDATE threads SET agent_session=? WHERE key=?`).run(session, key); }
  setModel(key: string, model: string) { this.db.prepare(`UPDATE threads SET model=? WHERE key=?`).run(model, key); }
  // Sets key to value unless it already holds it; true when it changed (e.g. one dream per day).
  claimMeta(key: string, value: string): boolean {
    return this.db.prepare(`INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value != excluded.value`).run(key, value).changes === 1;
  }
  getMeta(key: string): string | undefined { return (this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined)?.value; }
  setMeta(key: string, value: string | null) {
    if (value === null) this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key);
    else this.db.prepare(`INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
  }
  // Messages that arrived while a deploy waited for running tasks; replayed in order once the bot is back.
  queue(row: QueuedRow) { this.db.prepare(`INSERT INTO queued (key, user, text, channel, ts, created) VALUES (?, ?, ?, ?, ?, ?)`).run(row.key, row.user, row.text, row.channel, row.ts, Date.now()); }
  takeQueued(): QueuedRow[] {
    const rows = this.db.prepare(`SELECT key, user, text, channel, ts FROM queued ORDER BY id`).all() as unknown as QueuedRow[];
    this.db.prepare(`DELETE FROM queued`).run();
    return rows;
  }
  // People the owner let into a thread with 🚀: their messages reach Claude without asking again.
  allowGuest(key: string, user: string) { this.db.prepare(`INSERT OR IGNORE INTO guests VALUES (?, ?)`).run(key, user); }
  isGuest(key: string, user: string): boolean { return !!this.db.prepare(`SELECT 1 FROM guests WHERE key=? AND user=?`).get(key, user); }
  addPending(row: PendingRow) { this.db.prepare(`INSERT OR REPLACE INTO pending VALUES (?, ?, ?, ?, ?)`).run(row.prompt_ts, row.key, row.user, row.text, Date.now()); }
  takePending(promptTs: string): PendingRow | undefined {
    const row = this.db.prepare(`SELECT prompt_ts, key, user, text FROM pending WHERE prompt_ts=?`).get(promptTs) as PendingRow | undefined;
    if (row) this.db.prepare(`DELETE FROM pending WHERE prompt_ts=?`).run(promptTs);
    return row;
  }
  addSchedule(row: Omit<ScheduleRow, "id" | "last_error">): number {
    return Number(this.db.prepare(`INSERT INTO schedules (key, channel, owner, prompt, spec, next_at, created) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(row.key, row.channel, row.owner, row.prompt, row.spec, row.next_at, Date.now()).lastInsertRowid);
  }
  schedules(channel: string): ScheduleRow[] { return this.db.prepare(`SELECT ${SCHEDULE} FROM schedules WHERE channel=? ORDER BY next_at`).all(channel) as unknown as ScheduleRow[]; }
  dueSchedules(now: number): ScheduleRow[] { return this.db.prepare(`SELECT ${SCHEDULE} FROM schedules WHERE next_at <= ? ORDER BY next_at`).all(now) as unknown as ScheduleRow[]; }
  // Claims the run that was due at `from`: moves the task to its next run, or removes it when there is none. False when
  // it was cancelled or already claimed, so a task can't start twice.
  advanceSchedule(id: number, from: number, next: number | null): boolean {
    return (next === null ? this.db.prepare(`DELETE FROM schedules WHERE id=? AND next_at=?`).run(id, from)
      : this.db.prepare(`UPDATE schedules SET next_at=?, last_error=NULL WHERE id=? AND next_at=?`).run(next, id, from)).changes === 1;
  }
  // True when this is a new error for the task, so each one is reported once.
  setScheduleError(id: number, error: string): boolean { return this.db.prepare(`UPDATE schedules SET last_error=? WHERE id=? AND last_error IS NOT ?`).run(error, id, error).changes === 1; }
  removeSchedule(id: number) { this.db.prepare(`DELETE FROM schedules WHERE id=?`).run(id); }
}
