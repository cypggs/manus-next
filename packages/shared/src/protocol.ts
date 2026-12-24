/**
 * @manus-next/shared — Frozen Full-Stack Protocol & Domain Types
 *
 * Core product invariants:
 * 1. Single Shared Persistent E2B Computer Sandbox across Main Session & all Side-Chats.
 * 2. Main Session ("main", singleton pinned at top) + Side-Chats ("side", topic-isolated).
 * 3. Invisible Dual-Model Channel per session:
 *    - Parent Agent (Coordinator): handles instant user messages, memory Q&A, mid-run user
 *      interruptions/steering, and dispatches TaskSpec to Child Agent.
 *    - Child Agent (Executor): executes Plan-Act-Verify loops inside the shared E2B Sandbox.
 *    The UI presents ONE unified personal agent identity; internal channel tags drive timeline UI.
 */

export type SessionKind = 'main' | 'side';

export type SessionRunState = 'idle' | 'thinking' | 'executing' | 'steering' | 'error';

export interface SessionSummary {
  id: string;
  kind: SessionKind;
  title: string;
  pinned: boolean;
  runState: SessionRunState;
  activeTaskTitle?: string | null;
  lastMessagePreview?: string | null;
  workspaceSubdir: string;
  createdAt: string;
  updatedAt: string;
}

export type MessageRole = 'user' | 'assistant' | 'system';

/**
 * Internal source channel metadata (never forces user to pick models/agents;
 * used only so UI can render instant front-desk replies cleanly alongside running tasks).
 */
export type AgentChannelTag = 'user' | 'parent_coordinator' | 'child_executor' | 'automation';

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sandboxPath?: string;
  downloadUrl: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: MessageRole;
  channel: AgentChannelTag;
  content: string;
  taskRunId?: string | null;
  isInterruptionAck?: boolean;
  attachments?: ChatAttachment[];
  createdAt: string;
}

export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';

export interface TaskPlanStep {
  id: string;
  index: number;
  title: string;
  status: PlanStepStatus;
  summary?: string;
}

export type ToolCategory = 'bash' | 'file' | 'browser' | 'desktop' | 'plan' | 'memory' | 'artifact';

export interface ToolActionFrame {
  id: string;
  taskRunId: string;
  sessionId: string;
  stepId?: string | null;
  category: ToolCategory;
  toolName: string;
  label: string;
  status: 'running' | 'completed' | 'failed';
  inputPreview: string;
  outputPreview?: string;
  /** Optional base64 data URI or `/api/sandbox/screenshots/:id` URL for Computer playback scrubber */
  screenshotUrl?: string | null;
  /** Relevant file path or URL inspected/modified in this step */
  targetRef?: string | null;
  startedAt: string;
  completedAt?: string | null;
}

export type TaskRunStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';

export interface TaskRunRecord {
  id: string;
  sessionId: string;
  goal: string;
  status: TaskRunStatus;
  planSteps: TaskPlanStep[];
  actions: ToolActionFrame[];
  steerHistory: string[];
  finalSummary?: string | null;
  error?: string | null;
  startedAt: string;
  completedAt?: string | null;
}

export type SandboxLifecycleStatus =
  | 'uninitialized'
  | 'booting'
  | 'ready'
  | 'reconnecting'
  | 'paused'
  | 'error';

export interface SharedSandboxInfo {
  status: SandboxLifecycleStatus;
  sandboxId: string | null;
  templateId: string;
  templateName: string;
  workspaceRoot: string;
  desktopReady: boolean;
  terminalReady: boolean;
  browserCdpReady: boolean;
  /** Proxied local path on this server (zero token exposure): `/api/computer/desktop/desktop.html` */
  desktopEmbedUrl: string;
  /** Proxied local path on this server (zero token exposure): `/api/computer/terminal/` */
  terminalEmbedUrl: string;
  latestScreenshotUrl?: string | null;
  uptimeSeconds?: number;
  expiresAt?: string | null;
  lastActiveAt?: string | null;
  error?: string | null;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  sizeBytes: number;
  modifiedAt?: string;
}

export interface ArtifactRecord {
  id: string;
  sessionId: string;
  taskRunId?: string | null;
  title: string;
  kind: 'html' | 'markdown' | 'code' | 'image' | 'pdf' | 'file';
  sandboxPath: string;
  mimeType: string;
  sizeBytes?: number;
  previewUrl: string;
  downloadUrl: string;
  createdAt: string;
}

export interface MemoryRecord {
  id: string;
  category: 'profile' | 'preference' | 'project' | 'fact' | 'instruction';
  content: string;
  sourceSessionId?: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GoalRecord {
  id: string;
  title: string;
  description: string;
  status: 'active' | 'completed';
  progressNotes: Array<{ id: string; note: string; createdAt: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRecord {
  id: string;
  name: string;
  cronExpression: string;
  prompt: string;
  enabled: boolean;
  targetSessionId: string;
  lastRunAt?: string | null;
  lastOutcome?: string | null;
  createdAt: string;
}

export interface SkillSummary {
  slug: string;
  name: string;
  category: 'local' | 'hybrid' | 'external' | 'guide';
  description: string;
  sandboxPath: string;
  triggers: string[];
}

/**
 * Real-time SSE events emitted from `GET /api/events` (and `GET /api/sessions/:id/events`)
 */
export type RealtimeEvent =
  | { type: 'connected'; timestamp: string; sandbox: SharedSandboxInfo }
  | { type: 'sandbox.status'; sandbox: SharedSandboxInfo }
  | { type: 'session.updated'; session: SessionSummary }
  | { type: 'message.created'; message: ChatMessage }
  | { type: 'message.delta'; sessionId: string; messageId: string; channel: AgentChannelTag; delta: string }
  | { type: 'task.updated'; task: TaskRunRecord }
  | { type: 'action.updated'; action: ToolActionFrame }
  | { type: 'artifact.created'; artifact: ArtifactRecord }
  | { type: 'memory.updated'; memory: MemoryRecord };

/**
 * Standard REST API Endpoint Summary (Frozen Contract):
 *
 * Health & System:
 *   GET    /api/health                          -> { ok: boolean, version: string, sandbox: SharedSandboxInfo, models: { parent: string, child: string, childPro: string } }
 *
 * Sessions & Dual-Channel Messaging:
 *   GET    /api/sessions                        -> { sessions: SessionSummary[] } (always includes pinned 'main' session)
 *   POST   /api/sessions                        -> body: { title?: string, kind?: 'side' } -> { session: SessionSummary }
 *   GET    /api/sessions/:id                    -> { session: SessionSummary, messages: ChatMessage[], tasks: TaskRunRecord[], artifacts: ArtifactRecord[] }
 *   PATCH  /api/sessions/:id                    -> body: { title?: string } -> { session: SessionSummary }
 *   DELETE /api/sessions/:id                    -> { ok: true } ('main' cannot be deleted, only cleared if requested)
 *   POST   /api/sessions/:id/messages           -> body: { content: string, proMode?: boolean, attachmentPaths?: string[] } -> { userMessage: ChatMessage, accepted: true, activeTaskId?: string | null }
 *   POST   /api/sessions/:id/stop               -> cancels active Child Agent task in this session -> { ok: true }
 *
 * Realtime Stream:
 *   GET    /api/events                          -> text/event-stream (SSE broadcasting RealtimeEvent JSON payloads)
 *
 * Shared E2B Computer & Reverse Proxies:
 *   GET    /api/sandbox/status                  -> { sandbox: SharedSandboxInfo }
 *   POST   /api/sandbox/ensure                  -> boots or reconnects shared sandbox + starts desktop/terminal -> { sandbox: SharedSandboxInfo }
 *   POST   /api/sandbox/restart-services        -> restarts VNC/desktop/terminal/browser inside shared sandbox -> { sandbox: SharedSandboxInfo }
 *   GET    /api/sandbox/screenshot              -> { screenshotUrl: string, capturedAt: string }
 *   GET    /api/sandbox/files?path=...          -> { path: string, entries: WorkspaceFileEntry[] }
 *   GET    /api/sandbox/files/content?path=...  -> raw file bytes or { content: string, mimeType: string } (`?raw=1` streams raw file with Content-Type)
 *   POST   /api/sandbox/files/content           -> body: { path: string, content: string } -> { ok: true }
 *   POST   /api/sandbox/files/upload            -> multipart/form-data (`file`, `dir`) -> { path: string, entry: WorkspaceFileEntry }
 *   ALL    /api/computer/desktop/*              -> HTTP + WebSocket reverse proxy to E2B port 6080 (noVNC `/desktop.html` + `/websockify`)
 *   ALL    /api/computer/terminal/*             -> HTTP + WebSocket reverse proxy to E2B port 7681 (`ttyd` web terminal + `/ws`)
 *
 * Personal AI Agent Surfaces (Memory, Goals, Automations, Skills, Artifacts):
 *   GET    /api/memories                        -> { memories: MemoryRecord[] }
 *   POST   /api/memories                        -> body: { category, content, pinned?: boolean } -> { memory: MemoryRecord }
 *   DELETE /api/memories/:id                    -> { ok: true }
 *   GET    /api/goals                           -> { goals: GoalRecord[] }
 *   POST   /api/goals                           -> body: { title: string, description?: string } -> { goal: GoalRecord }
 *   PATCH  /api/goals/:id                       -> body: { title?: string, status?: 'active' | 'completed', note?: string } -> { goal: GoalRecord }
 *   DELETE /api/goals/:id                       -> { ok: true }
 *   GET    /api/automations                     -> { automations: AutomationRecord[] }
 *   POST   /api/automations                     -> body: { name, cronExpression, prompt, targetSessionId?: string } -> { automation: AutomationRecord }
 *   PATCH  /api/automations/:id                 -> body: { enabled?: boolean, name?: string, cronExpression?: string, prompt?: string } -> { automation: AutomationRecord }
 *   DELETE /api/automations/:id                 -> { ok: true }
 *   GET    /api/skills                          -> { skills: SkillSummary[] }
 *   GET    /api/artifacts                       -> { artifacts: ArtifactRecord[] }
 */
