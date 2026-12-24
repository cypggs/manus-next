import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  ArtifactRecord,
  AutomationRecord,
  ChatAttachment,
  ChatMessage,
  GoalRecord,
  MemoryRecord,
  SessionKind,
  SessionRunState,
  SessionSummary,
  TaskRunRecord
} from '@manus-next/shared';
import { MAIN_SESSION_ID, WORKSPACE_ROOT, newId, nowIso, safeJsonParse, truncateEnd } from './util.js';

export const MAIN_SESSION_TITLE = '主会话 · Personal Agent';

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  run_state TEXT NOT NULL DEFAULT 'idle',
  active_task_title TEXT,
  last_message_preview TEXT,
  workspace_subdir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  channel TEXT NOT NULL,
  content TEXT NOT NULL,
  task_run_id TEXT,
  is_interruption_ack INTEGER NOT NULL DEFAULT 0,
  attachments TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  plan_steps TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]',
  steer_history TEXT NOT NULL DEFAULT '[]',
  final_summary TEXT,
  error TEXT,
  model TEXT,
  automation_id TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_runs_session ON task_runs(session_id, started_at);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  task_run_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  sandbox_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  preview_url TEXT NOT NULL,
  download_url TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, created_at);
CREATE TABLE IF NOT EXISTS memories (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  source_session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content, category, content='memories', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, category) VALUES (new.rowid, new.content, new.category);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.rowid, old.content, old.category);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.rowid, old.content, old.category);
  INSERT INTO memories_fts(rowid, content, category) VALUES (new.rowid, new.content, new.category);
END;
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  progress_notes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron_expression TEXT NOT NULL,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  target_session_id TEXT NOT NULL DEFAULT 'main',
  last_run_at TEXT,
  last_outcome TEXT,
  created_at TEXT NOT NULL
);
`;

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * Build FTS5 (trigram tokenizer) MATCH terms plus LIKE fallbacks for short terms.
 * - Latin/digit words >= 3 chars become quoted phrases.
 * - CJK runs >= 3 chars are split into overlapping trigrams (trigram tokenizer matches substrings).
 * - Words/runs of exactly 2 chars (e.g. "端口", "UI") fall back to LIKE.
 */
export function buildMemoryQuery(text: string): { match: string | null; likes: string[] } {
  const phrases = new Set<string>();
  const likes = new Set<string>();
  const segments = text.toLowerCase().match(/[\p{L}\p{N}_\-.]+/gu) ?? [];
  for (const seg of segments) {
    // Split mixed segments into CJK runs and non-CJK runs.
    const runs = seg.match(new RegExp(`${CJK_RE.source}+|[^\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff]+`, 'gu')) ?? [];
    for (const run of runs) {
      if (CJK_RE.test(run)) {
        const chars = [...run];
        if (chars.length >= 3) {
          for (let i = 0; i + 3 <= chars.length; i++) phrases.add(chars.slice(i, i + 3).join(''));
        } else if (chars.length === 2) {
          likes.add(run);
        }
      } else {
        const w = run.replace(/^[-_.]+|[-_.]+$/g, '');
        if (w.length >= 3) phrases.add(w);
        else if (w.length === 2) likes.add(w);
      }
    }
  }
  const list = [...phrases].slice(0, 48);
  const match = list.length ? list.map((p) => `"${p.replace(/"/g, '""')}"`).join(' OR ') : null;
  return { match, likes: [...likes].slice(0, 12) };
}

export interface CreateMessageInput {
  sessionId: string;
  role: ChatMessage['role'];
  channel: ChatMessage['channel'];
  content: string;
  taskRunId?: string | null;
  isInterruptionAck?: boolean;
  attachments?: ChatAttachment[];
  id?: string;
}

export interface TaskRunExtras {
  model?: string | null;
  automationId?: string | null;
}

export class OrchestratorStore {
  readonly db: Database.Database;
  private seq = 0;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    if (dbPath !== ':memory:') {
      // Conversation history and personal memories must not be group/world readable.
      try { fs.chmodSync(dbPath, 0o600); } catch { /* Non-fatal on filesystems without POSIX modes. */ }
    }
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages').get() as { m: number };
    this.seq = row.m;
    this.ensureMainSession();
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  // ---------------------------------------------------------------- sessions
  ensureMainSession(): SessionSummary {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions (id, kind, title, pinned, run_state, workspace_subdir, created_at, updated_at)
         VALUES (?, 'main', ?, 1, 'idle', ?, ?, ?)`
      )
      .run(MAIN_SESSION_ID, MAIN_SESSION_TITLE, WORKSPACE_ROOT, now, now);
    return this.getSession(MAIN_SESSION_ID)!;
  }

  /** On boot, anything that was mid-flight is no longer running: converge to a consistent idle state. */
  recoverAfterRestart(): number {
    const now = nowIso();
    const info = this.db
      .prepare(
        `UPDATE task_runs SET status = 'cancelled', error = COALESCE(error, 'Interrupted by server restart'), completed_at = ?
         WHERE status IN ('queued', 'running')`
      )
      .run(now);
    this.db.prepare(`UPDATE sessions SET run_state = 'idle', active_task_title = NULL WHERE run_state != 'idle' OR active_task_title IS NOT NULL`).run();
    return info.changes;
  }

  private rowToSession(r: Row): SessionSummary {
    return {
      id: r.id as string,
      kind: r.kind as SessionKind,
      title: r.title as string,
      pinned: Boolean(r.pinned),
      runState: r.run_state as SessionRunState,
      activeTaskTitle: (r.active_task_title as string | null) ?? null,
      lastMessagePreview: (r.last_message_preview as string | null) ?? null,
      workspaceSubdir: r.workspace_subdir as string,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string
    };
  }

  listSessions(): SessionSummary[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions ORDER BY pinned DESC, CASE kind WHEN 'main' THEN 0 ELSE 1 END, updated_at DESC`)
      .all() as Row[];
    return rows.map((r) => this.rowToSession(r));
  }

  getSession(id: string): SessionSummary | null {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToSession(r) : null;
  }

  createSideSession(title?: string): SessionSummary {
    const id = newId('side');
    const now = nowIso();
    const finalTitle = title?.trim() || `旁聊 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    this.db
      .prepare(
        `INSERT INTO sessions (id, kind, title, pinned, run_state, workspace_subdir, created_at, updated_at)
         VALUES (?, 'side', ?, 0, 'idle', ?, ?, ?)`
      )
      .run(id, finalTitle.slice(0, 200), WORKSPACE_ROOT, now, now);
    return this.getSession(id)!;
  }

  updateSession(
    id: string,
    patch: Partial<Pick<SessionSummary, 'title' | 'runState' | 'activeTaskTitle' | 'lastMessagePreview'>>,
    touch = true
  ): SessionSummary | null {
    const cur = this.getSession(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.db
      .prepare(
        `UPDATE sessions SET title = ?, run_state = ?, active_task_title = ?, last_message_preview = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        next.title,
        next.runState,
        next.activeTaskTitle ?? null,
        next.lastMessagePreview ?? null,
        touch ? nowIso() : cur.updatedAt,
        id
      );
    return this.getSession(id);
  }

  deleteSession(id: string): boolean {
    if (id === MAIN_SESSION_ID) return false;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM task_runs WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM artifacts WHERE session_id = ?').run(id);
      return this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0;
    });
    return tx();
  }

  clearSessionHistory(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      this.db.prepare(`DELETE FROM task_runs WHERE session_id = ? AND status NOT IN ('queued','running')`).run(id);
      this.db.prepare('UPDATE sessions SET last_message_preview = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
    });
    tx();
  }

  // ---------------------------------------------------------------- messages
  private rowToMessage(r: Row): ChatMessage {
    const msg: ChatMessage = {
      id: r.id as string,
      sessionId: r.session_id as string,
      role: r.role as ChatMessage['role'],
      channel: r.channel as ChatMessage['channel'],
      content: r.content as string,
      taskRunId: (r.task_run_id as string | null) ?? null,
      createdAt: r.created_at as string
    };
    if (r.is_interruption_ack) msg.isInterruptionAck = true;
    const att = safeJsonParse<ChatAttachment[] | null>(r.attachments as string | null, null);
    if (att && att.length) msg.attachments = att;
    return msg;
  }

  createMessage(input: CreateMessageInput): ChatMessage {
    const id = input.id ?? newId('msg');
    const createdAt = nowIso();
    this.seq += 1;
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, channel, content, task_run_id, is_interruption_ack, attachments, created_at, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sessionId,
        input.role,
        input.channel,
        input.content,
        input.taskRunId ?? null,
        input.isInterruptionAck ? 1 : 0,
        input.attachments && input.attachments.length ? JSON.stringify(input.attachments) : null,
        createdAt,
        this.seq
      );
    this.db
      .prepare('UPDATE sessions SET last_message_preview = ?, updated_at = ? WHERE id = ?')
      .run(truncateEnd(input.content, 160), createdAt, input.sessionId);
    return this.rowToMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row);
  }

  listMessages(sessionId: string, limit?: number): ChatMessage[] {
    if (limit) {
      const rows = this.db
        .prepare('SELECT * FROM (SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC')
        .all(sessionId, limit) as Row[];
      return rows.map((r) => this.rowToMessage(r));
    }
    const rows = this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC').all(sessionId) as Row[];
    return rows.map((r) => this.rowToMessage(r));
  }

  // ---------------------------------------------------------------- task runs
  private rowToTask(r: Row): TaskRunRecord {
    return {
      id: r.id as string,
      sessionId: r.session_id as string,
      goal: r.goal as string,
      status: r.status as TaskRunRecord['status'],
      planSteps: safeJsonParse(r.plan_steps as string, []),
      actions: safeJsonParse(r.actions as string, []),
      steerHistory: safeJsonParse(r.steer_history as string, []),
      finalSummary: (r.final_summary as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      startedAt: r.started_at as string,
      completedAt: (r.completed_at as string | null) ?? null
    };
  }

  createTaskRun(task: TaskRunRecord, extras: TaskRunExtras = {}): TaskRunRecord {
    this.db
      .prepare(
        `INSERT INTO task_runs (id, session_id, goal, status, plan_steps, actions, steer_history, final_summary, error, model, automation_id, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.sessionId,
        task.goal,
        task.status,
        JSON.stringify(task.planSteps),
        JSON.stringify(task.actions),
        JSON.stringify(task.steerHistory),
        task.finalSummary ?? null,
        task.error ?? null,
        extras.model ?? null,
        extras.automationId ?? null,
        task.startedAt,
        task.completedAt ?? null
      );
    return task;
  }

  saveTaskRun(task: TaskRunRecord): void {
    this.db
      .prepare(
        `UPDATE task_runs SET goal = ?, status = ?, plan_steps = ?, actions = ?, steer_history = ?, final_summary = ?, error = ?, completed_at = ? WHERE id = ?`
      )
      .run(
        task.goal,
        task.status,
        JSON.stringify(task.planSteps),
        JSON.stringify(task.actions),
        JSON.stringify(task.steerHistory),
        task.finalSummary ?? null,
        task.error ?? null,
        task.completedAt ?? null,
        task.id
      );
  }

  getTaskRun(id: string): TaskRunRecord | null {
    const r = this.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToTask(r) : null;
  }

  getTaskAutomationId(id: string): string | null {
    const r = this.db.prepare('SELECT automation_id FROM task_runs WHERE id = ?').get(id) as Row | undefined;
    return (r?.automation_id as string | null) ?? null;
  }

  listTaskRuns(sessionId: string, limit?: number): TaskRunRecord[] {
    const rows = limit
      ? (this.db
          .prepare('SELECT * FROM (SELECT * FROM task_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT ?) ORDER BY started_at ASC')
          .all(sessionId, limit) as Row[])
      : (this.db.prepare('SELECT * FROM task_runs WHERE session_id = ? ORDER BY started_at ASC').all(sessionId) as Row[]);
    return rows.map((r) => this.rowToTask(r));
  }

  // ---------------------------------------------------------------- artifacts
  private rowToArtifact(r: Row): ArtifactRecord {
    const a: ArtifactRecord = {
      id: r.id as string,
      sessionId: r.session_id as string,
      taskRunId: (r.task_run_id as string | null) ?? null,
      title: r.title as string,
      kind: r.kind as ArtifactRecord['kind'],
      sandboxPath: r.sandbox_path as string,
      mimeType: r.mime_type as string,
      previewUrl: r.preview_url as string,
      downloadUrl: r.download_url as string,
      createdAt: r.created_at as string
    };
    if (typeof r.size_bytes === 'number') a.sizeBytes = r.size_bytes;
    return a;
  }

  createArtifact(a: ArtifactRecord): ArtifactRecord {
    this.db
      .prepare(
        `INSERT INTO artifacts (id, session_id, task_run_id, title, kind, sandbox_path, mime_type, size_bytes, preview_url, download_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        a.id,
        a.sessionId,
        a.taskRunId ?? null,
        a.title,
        a.kind,
        a.sandboxPath,
        a.mimeType,
        a.sizeBytes ?? null,
        a.previewUrl,
        a.downloadUrl,
        a.createdAt
      );
    return a;
  }

  listArtifacts(filter: { sessionId?: string; taskRunId?: string } = {}): ArtifactRecord[] {
    let rows: Row[];
    if (filter.taskRunId) {
      rows = this.db.prepare('SELECT * FROM artifacts WHERE task_run_id = ? ORDER BY created_at ASC').all(filter.taskRunId) as Row[];
    } else if (filter.sessionId) {
      rows = this.db.prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY created_at ASC').all(filter.sessionId) as Row[];
    } else {
      rows = this.db.prepare('SELECT * FROM artifacts ORDER BY created_at DESC').all() as Row[];
    }
    return rows.map((r) => this.rowToArtifact(r));
  }

  // ---------------------------------------------------------------- memories
  private rowToMemory(r: Row): MemoryRecord {
    return {
      id: r.id as string,
      category: r.category as MemoryRecord['category'],
      content: r.content as string,
      sourceSessionId: (r.source_session_id as string | null) ?? null,
      pinned: Boolean(r.pinned),
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string
    };
  }

  createMemory(input: {
    category: MemoryRecord['category'];
    content: string;
    pinned?: boolean;
    sourceSessionId?: string | null;
  }): MemoryRecord {
    const id = newId('mem');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO memories (id, category, content, source_session_id, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.category, input.content.trim(), input.sourceSessionId ?? null, input.pinned ? 1 : 0, now, now);
    return this.getMemory(id)!;
  }

  updateMemory(id: string, patch: Partial<Pick<MemoryRecord, 'content' | 'category' | 'pinned'>>): MemoryRecord | null {
    const cur = this.getMemory(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.db
      .prepare('UPDATE memories SET content = ?, category = ?, pinned = ?, updated_at = ? WHERE id = ?')
      .run(next.content, next.category, next.pinned ? 1 : 0, nowIso(), id);
    return this.getMemory(id);
  }

  getMemory(id: string): MemoryRecord | null {
    const r = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToMemory(r) : null;
  }

  listMemories(): MemoryRecord[] {
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC').all() as Row[];
    return rows.map((r) => this.rowToMemory(r));
  }

  listPinnedMemories(limit = 20): MemoryRecord[] {
    const rows = this.db.prepare('SELECT * FROM memories WHERE pinned = 1 ORDER BY updated_at DESC LIMIT ?').all(limit) as Row[];
    return rows.map((r) => this.rowToMemory(r));
  }

  deleteMemory(id: string): boolean {
    return this.db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0;
  }

  /** FTS5 trigram search (bm25-ranked) with LIKE fallback for 2-char terms. */
  searchMemories(query: string, limit = 8): MemoryRecord[] {
    const { match, likes } = buildMemoryQuery(query);
    const seen = new Map<string, MemoryRecord>();
    if (match) {
      try {
        const rows = this.db
          .prepare(
            `SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
             WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts), m.pinned DESC, m.updated_at DESC LIMIT ?`
          )
          .all(match, limit) as Row[];
        for (const r of rows) seen.set(r.id as string, this.rowToMemory(r));
      } catch {
        /* malformed MATCH expression — fall through to LIKE */
      }
    }
    if (seen.size < limit && likes.length) {
      const clauses = likes.map(() => 'LOWER(content) LIKE ?').join(' OR ');
      const rows = this.db
        .prepare(`SELECT * FROM memories WHERE ${clauses} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
        .all(...likes.map((l) => `%${l}%`), limit) as Row[];
      for (const r of rows) if (!seen.has(r.id as string) && seen.size < limit) seen.set(r.id as string, this.rowToMemory(r));
    }
    return [...seen.values()];
  }

  /** Memories relevant to a message: pinned first, then FTS hits, de-duplicated. */
  relevantMemories(query: string, limit = 12): MemoryRecord[] {
    const out = new Map<string, MemoryRecord>();
    for (const m of this.listPinnedMemories(limit)) out.set(m.id, m);
    for (const m of this.searchMemories(query, limit)) if (out.size < limit * 2) out.set(m.id, m);
    if (out.size === 0) {
      for (const m of this.db.prepare('SELECT * FROM memories ORDER BY updated_at DESC LIMIT 5').all() as Row[]) {
        const rec = this.rowToMemory(m);
        out.set(rec.id, rec);
      }
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------------- goals
  private rowToGoal(r: Row): GoalRecord {
    return {
      id: r.id as string,
      title: r.title as string,
      description: r.description as string,
      status: r.status as GoalRecord['status'],
      progressNotes: safeJsonParse(r.progress_notes as string, []),
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string
    };
  }

  createGoal(input: { title: string; description?: string }): GoalRecord {
    const id = newId('goal');
    const now = nowIso();
    this.db
      .prepare(`INSERT INTO goals (id, title, description, status, progress_notes, created_at, updated_at) VALUES (?, ?, ?, 'active', '[]', ?, ?)`)
      .run(id, input.title.trim(), input.description?.trim() ?? '', now, now);
    return this.getGoal(id)!;
  }

  getGoal(id: string): GoalRecord | null {
    const r = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToGoal(r) : null;
  }

  listGoals(): GoalRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM goals ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC`)
      .all() as Row[];
    return rows.map((r) => this.rowToGoal(r));
  }

  updateGoal(
    id: string,
    patch: { title?: string; description?: string; status?: GoalRecord['status']; note?: string }
  ): GoalRecord | null {
    const cur = this.getGoal(id);
    if (!cur) return null;
    const notes = [...cur.progressNotes];
    if (patch.note && patch.note.trim()) notes.push({ id: newId('note'), note: patch.note.trim(), createdAt: nowIso() });
    this.db
      .prepare('UPDATE goals SET title = ?, description = ?, status = ?, progress_notes = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.title?.trim() || cur.title,
        patch.description ?? cur.description,
        patch.status ?? cur.status,
        JSON.stringify(notes),
        nowIso(),
        id
      );
    return this.getGoal(id);
  }

  deleteGoal(id: string): boolean {
    return this.db.prepare('DELETE FROM goals WHERE id = ?').run(id).changes > 0;
  }

  // ---------------------------------------------------------------- automations
  private rowToAutomation(r: Row): AutomationRecord {
    return {
      id: r.id as string,
      name: r.name as string,
      cronExpression: r.cron_expression as string,
      prompt: r.prompt as string,
      enabled: Boolean(r.enabled),
      targetSessionId: r.target_session_id as string,
      lastRunAt: (r.last_run_at as string | null) ?? null,
      lastOutcome: (r.last_outcome as string | null) ?? null,
      createdAt: r.created_at as string
    };
  }

  createAutomation(input: { name: string; cronExpression: string; prompt: string; targetSessionId?: string; enabled?: boolean }): AutomationRecord {
    const id = newId('auto');
    this.db
      .prepare(
        `INSERT INTO automations (id, name, cron_expression, prompt, enabled, target_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.cronExpression.trim(),
        input.prompt,
        input.enabled === false ? 0 : 1,
        input.targetSessionId || MAIN_SESSION_ID,
        nowIso()
      );
    return this.getAutomation(id)!;
  }

  getAutomation(id: string): AutomationRecord | null {
    const r = this.db.prepare('SELECT * FROM automations WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToAutomation(r) : null;
  }

  listAutomations(): AutomationRecord[] {
    const rows = this.db.prepare('SELECT * FROM automations ORDER BY created_at ASC').all() as Row[];
    return rows.map((r) => this.rowToAutomation(r));
  }

  updateAutomation(
    id: string,
    patch: Partial<Pick<AutomationRecord, 'name' | 'cronExpression' | 'prompt' | 'enabled' | 'targetSessionId' | 'lastRunAt' | 'lastOutcome'>>
  ): AutomationRecord | null {
    const cur = this.getAutomation(id);
    if (!cur) return null;
    const n = { ...cur, ...patch };
    this.db
      .prepare(
        `UPDATE automations SET name = ?, cron_expression = ?, prompt = ?, enabled = ?, target_session_id = ?, last_run_at = ?, last_outcome = ? WHERE id = ?`
      )
      .run(n.name, n.cronExpression, n.prompt, n.enabled ? 1 : 0, n.targetSessionId, n.lastRunAt ?? null, n.lastOutcome ?? null, id);
    return this.getAutomation(id);
  }

  deleteAutomation(id: string): boolean {
    return this.db.prepare('DELETE FROM automations WHERE id = ?').run(id).changes > 0;
  }
}
