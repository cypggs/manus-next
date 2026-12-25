import path from 'node:path';
import type {
  ArtifactRecord,
  AutomationRecord,
  ChatAttachment,
  ChatMessage,
  GoalRecord,
  MemoryRecord,
  RealtimeEvent,
  SessionRunState,
  SessionSummary,
  TaskRunRecord,
  ToolActionFrame
} from '@manus-next/shared';
import type { AppConfig } from '../config.js';
import type { SandboxService } from '../contracts.js';
import { AutomationScheduler, isValidCron } from './automations.js';
import { ChildExecutor, TaskAbortError, type ChildOutcome, type ChildRunHandle } from './child.js';
import { EventHub } from './events.js';
import { DeepSeekClient, type LlmClient, type LlmMessage } from './llm.js';
import { extractMemories } from './memory.js';
import { runParentTurn } from './parent.js';
import { buildChildSystemPrompt, buildChildTaskMessage } from './prompts.js';
import { SkillsRegistry } from './skills.js';
import { OrchestratorStore, type CreateMessageInput } from './store.js';
import {
  MAIN_SESSION_ID,
  WORKSPACE_ROOT,
  artifactKindForPath,
  errorMessage,
  mimeForPath,
  newId,
  nowIso,
  resolveSandboxPath,
  truncateEnd
} from './util.js';

export interface OrchestratorOptions {
  /** Inject an LLM client (tests use scripted fakes). Defaults to the DeepSeek fetch client. */
  llm?: LlmClient;
  /** SQLite path; defaults to `${config.dataDir}/manus-next.db`. */
  dbPath?: string;
  maxChildIterations?: number;
  enableCron?: boolean;
  cronTimezone?: string;
  autoMemoryExtraction?: boolean;
  heartbeatMs?: number;
  parentHistoryLimit?: number;
  /** Observe every child LLM request (wire-invariant assertions in tests). */
  onChildLlmRequest?: (taskId: string, messages: LlmMessage[]) => void;
}

export interface ChildTaskSpec {
  goal: string;
  context?: string;
  workspaceSubdir?: string;
  useProModel?: boolean;
  automationId?: string | null;
  steers?: string[];
}

export interface ActiveRun extends ChildRunHandle {
  sessionId: string;
  spec: ChildTaskSpec;
  model: string;
  automationId: string | null;
  done: Promise<void>;
  finalized: boolean;
}

export interface PostMessageInput {
  content: string;
  proMode?: boolean;
  attachmentPaths?: string[];
}

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`Session not found: ${id}`);
    this.name = 'SessionNotFoundError';
  }
}

export class ValidationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ValidationError';
  }
}

/**
 * Core engine behind the invisible Parent (Coordinator) + Child (Executor) dual-model channel.
 * One active child run per session; all sessions share `deps.sandbox`.
 */
export class OrchestratorEngine {
  readonly store: OrchestratorStore;
  readonly hub: EventHub;
  readonly llm: LlmClient;
  readonly skills: SkillsRegistry;
  readonly config: AppConfig;
  readonly sandbox: SandboxService;
  readonly opts: Required<Pick<OrchestratorOptions, 'maxChildIterations' | 'autoMemoryExtraction' | 'parentHistoryLimit'>> &
    OrchestratorOptions;

  private readonly active = new Map<string, ActiveRun>();
  private readonly parentChains = new Map<string, Promise<void>>();
  private readonly parentAborts = new Map<string, Set<AbortController>>();
  private readonly stopEpochs = new Map<string, number>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly scheduler: AutomationScheduler;
  private closed = false;

  constructor(deps: { config: AppConfig; sandbox: SandboxService }, options: OrchestratorOptions = {}) {
    this.config = deps.config;
    this.sandbox = deps.sandbox;
    this.opts = {
      maxChildIterations: 25,
      autoMemoryExtraction: true,
      parentHistoryLimit: 24,
      ...options
    };
    this.store = new OrchestratorStore(options.dbPath ?? path.join(deps.config.dataDir, 'manus-next.db'));
    this.store.recoverAfterRestart();
    this.hub = new EventHub(options.heartbeatMs);
    this.llm = options.llm ?? new DeepSeekClient({ apiKey: deps.config.deepseekApiKey, baseUrl: deps.config.deepseekBaseUrl });
    this.skills = new SkillsRegistry(deps.sandbox);
    this.scheduler = new AutomationScheduler((id) => {
      void this.triggerAutomation(id).catch(() => {});
    }, options.cronTimezone);
    if (options.enableCron !== false) this.scheduler.sync(this.store.listAutomations());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get scheduledAutomationIds(): string[] {
    return this.scheduler.scheduledIds;
  }

  // ------------------------------------------------------------------ events & state

  broadcast(event: RealtimeEvent): void {
    if (this.closed) return;
    this.hub.broadcast(event);
  }

  emitSession(id: string): SessionSummary | null {
    if (this.closed) return null;
    const s = this.store.getSession(id);
    if (s) this.broadcast({ type: 'session.updated', session: s });
    return s;
  }

  setRunState(sessionId: string, runState: SessionRunState, activeTaskTitle?: string | null): void {
    if (this.closed) return;
    const patch: Partial<SessionSummary> = { runState };
    if (activeTaskTitle !== undefined) patch.activeTaskTitle = activeTaskTitle;
    if (this.store.updateSession(sessionId, patch, false)) this.emitSession(sessionId);
  }

  addMessage(input: CreateMessageInput): ChatMessage | null {
    if (this.closed || !this.store.getSession(input.sessionId)) return null;
    const msg = this.store.createMessage(input);
    this.broadcast({ type: 'message.created', message: msg });
    this.emitSession(input.sessionId);
    return msg;
  }

  getActiveRun(sessionId: string): ActiveRun | null {
    return this.active.get(sessionId) ?? null;
  }

  getActiveTask(sessionId: string): TaskRunRecord | null {
    return this.active.get(sessionId)?.task ?? null;
  }

  private persistTask(task: TaskRunRecord): void {
    if (this.closed) return;
    this.store.saveTaskRun(task);
    this.broadcast({ type: 'task.updated', task });
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.background.add(p);
    void p.finally(() => this.background.delete(p)).catch(() => {});
    return p;
  }

  // ------------------------------------------------------------------ sessions

  createSideSession(title?: string): SessionSummary {
    const s = this.store.createSideSession(title);
    this.emitSession(s.id);
    return s;
  }

  renameSession(id: string, title: string): SessionSummary {
    const s = this.store.updateSession(id, { title: title.trim().slice(0, 200) });
    if (!s) throw new SessionNotFoundError(id);
    this.emitSession(id);
    return s;
  }

  deleteSession(id: string): void {
    if (!this.store.getSession(id)) throw new SessionNotFoundError(id);
    if (id === MAIN_SESSION_ID) throw new ValidationError("The main session cannot be deleted (use ?clear=1 to clear its history)");
    this.bumpStopEpoch(id);
    this.abortParent(id);
    this.cancelActive(id, 'deleted', { announce: false });
    this.store.deleteSession(id);
  }

  clearSession(id: string): SessionSummary {
    if (!this.store.getSession(id)) throw new SessionNotFoundError(id);
    this.bumpStopEpoch(id);
    this.abortParent(id);
    this.cancelActive(id, 'stop', { announce: false });
    this.store.clearSessionHistory(id);
    this.store.updateSession(id, { runState: 'idle', activeTaskTitle: null });
    return this.emitSession(id)!;
  }

  // ------------------------------------------------------------------ messaging (parent channel)

  postUserMessage(
    sessionId: string,
    input: PostMessageInput
  ): { userMessage: ChatMessage; accepted: true; activeTaskId: string | null } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    const content = input.content.trim();
    if (!content) throw new ValidationError('content must be a non-empty string');
    const attachments: ChatAttachment[] = (input.attachmentPaths ?? [])
      .filter((p) => typeof p === 'string' && p.trim())
      .slice(0, 20)
      .map((p) => {
        const sandboxPath = resolveSandboxPath(p, WORKSPACE_ROOT);
        return {
          id: newId('att'),
          name: path.posix.basename(sandboxPath),
          mimeType: mimeForPath(sandboxPath),
          sizeBytes: 0,
          sandboxPath,
          downloadUrl: `/api/sandbox/files/content?path=${encodeURIComponent(sandboxPath)}&raw=1`
        };
      });
    // Warm the shared computer in parallel, even for a parent-only reply.
    void this.sandbox.ensureReady().catch(() => {});
    const userMessage = this.addMessage({ sessionId, role: 'user', channel: 'user', content, attachments })!;
    const activeTaskId = this.getActiveTask(sessionId)?.id ?? null;
    const epoch = this.stopEpochs.get(sessionId) ?? 0;

    // Serialize parent turns per session (each user message is handled in order),
    // while the child keeps running fully in parallel. Messages superseded by a Stop
    // (or session clear/delete) before their turn starts are dropped so cancelled
    // intents never resurrect a child task after Stop.
    const prev = this.parentChains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => {
        if (this.closed || !this.isStopEpochCurrent(sessionId, epoch)) return;
        return this.runParent(sessionId, userMessage, Boolean(input.proMode), epoch);
      });
    const chained = next.finally(() => {
      if (this.parentChains.get(sessionId) === chained) this.parentChains.delete(sessionId);
    });
    this.parentChains.set(sessionId, chained);
    this.track(chained);
    return { userMessage, accepted: true, activeTaskId };
  }

  isStopEpochCurrent(sessionId: string, epoch?: number): boolean {
    return epoch === undefined || (this.stopEpochs.get(sessionId) ?? 0) === epoch;
  }

  private bumpStopEpoch(sessionId: string): void {
    this.stopEpochs.set(sessionId, (this.stopEpochs.get(sessionId) ?? 0) + 1);
  }

  private async runParent(sessionId: string, userMessage: ChatMessage, proMode: boolean, epoch?: number): Promise<void> {
    if (this.closed || !this.store.getSession(sessionId)) return;
    const controller = new AbortController();
    let set = this.parentAborts.get(sessionId);
    if (!set) this.parentAborts.set(sessionId, (set = new Set()));
    set.add(controller);
    if (this.closed || !this.isStopEpochCurrent(sessionId, epoch) || !this.store.getSession(sessionId)) {
      set.delete(controller);
      return;
    }
    try {
      await runParentTurn(this, sessionId, userMessage, { proMode, signal: controller.signal, epoch });
    } finally {
      set.delete(controller);
    }
  }

  private abortParent(sessionId: string): void {
    for (const c of this.parentAborts.get(sessionId) ?? []) c.abort(new TaskAbortError('stop'));
  }

  // ------------------------------------------------------------------ child channel

  dispatchChildTask(sessionId: string, spec: ChildTaskSpec): TaskRunRecord {
    if (this.closed) throw new Error('Orchestrator is shut down');
    const session = this.store.getSession(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    if (this.active.has(sessionId)) throw new ValidationError('A task is already running in this session');
    const goal = spec.goal.trim();
    if (!goal) throw new ValidationError('goal must be non-empty');
    const model = spec.useProModel ? this.config.childProModel : this.config.childModel;
    const task: TaskRunRecord = {
      id: newId('task'),
      sessionId,
      goal,
      status: 'running',
      planSteps: [],
      actions: [],
      steerHistory: [...(spec.steers ?? [])],
      finalSummary: null,
      error: null,
      startedAt: nowIso(),
      completedAt: null
    };
    this.store.createTaskRun(task, { model, automationId: spec.automationId ?? null });
    const run: ActiveRun = {
      task,
      controller: new AbortController(),
      steerQueue: [],
      sessionId,
      spec: { ...spec, goal },
      model,
      automationId: spec.automationId ?? null,
      done: Promise.resolve(),
      finalized: false
    };
    this.active.set(sessionId, run);
    this.setRunState(sessionId, 'executing', truncateEnd(goal, 80));
    this.broadcast({ type: 'task.updated', task });
    run.done = this.track(this.executeRun(run).catch((err) => this.finalizeRun(run, { status: 'failed', summary: '', iterations: 0, error: errorMessage(err) })));
    return task;
  }

  private async executeRun(run: ActiveRun): Promise<void> {
    const session = this.store.getSession(run.sessionId);
    const cwd = run.spec.workspaceSubdir
      ? resolveSandboxPath(run.spec.workspaceSubdir, WORKSPACE_ROOT)
      : session?.workspaceSubdir || WORKSPACE_ROOT;
    const memories = this.store.relevantMemories(`${run.spec.goal} ${run.spec.context ?? ''}`, 8);
    const executor = new ChildExecutor({
      llm: this.llm,
      sandbox: this.sandbox,
      model: run.model,
      maxIterations: this.opts.maxChildIterations,
      cwd,
      systemPrompt: buildChildSystemPrompt({
        cwd,
        sandbox: this.sandbox.getInfo(),
        skills: this.skills.match(`${run.spec.goal} ${run.spec.context ?? ''}`),
        memories,
        now: new Date(),
        maxIterations: this.opts.maxChildIterations
      }),
      taskMessage: buildChildTaskMessage(run.spec.goal, run.spec.context, run.spec.steers ?? []),
      handle: run,
      onTaskChanged: (task) => this.persistTask(task),
      onAction: (frame, task) => this.recordAction(frame, task),
      onArtifact: (a) => this.registerArtifact(run, a),
      onSteerConsumed: () => {
        if (this.active.get(run.sessionId) === run && !run.finalized) this.setRunState(run.sessionId, 'executing');
      },
      onLlmRequest: this.opts.onChildLlmRequest ? (m) => this.opts.onChildLlmRequest?.(run.task.id, m) : undefined
    });
    const outcome = await executor.run();
    this.finalizeRun(run, outcome);
  }

  private recordAction(frame: ToolActionFrame, task: TaskRunRecord): void {
    const copy = { ...frame };
    const idx = task.actions.findIndex((a) => a.id === frame.id);
    if (idx >= 0) task.actions[idx] = copy;
    else task.actions.push(copy);
    if (this.closed) return;
    this.store.saveTaskRun(task);
    this.broadcast({ type: 'action.updated', action: copy });
  }

  private registerArtifact(
    run: ActiveRun,
    a: { path: string; title: string; kind?: ArtifactRecord['kind']; sizeBytes?: number }
  ): ArtifactRecord {
    const existing = this.store.listArtifacts({ taskRunId: run.task.id }).find((x) => x.sandboxPath === a.path);
    if (existing) return existing;
    const enc = encodeURIComponent(a.path);
    const art: ArtifactRecord = {
      id: newId('art'),
      sessionId: run.sessionId,
      taskRunId: run.task.id,
      title: truncateEnd(a.title, 160),
      kind: a.kind && ['html', 'markdown', 'code', 'image', 'pdf', 'file'].includes(a.kind) ? a.kind : artifactKindForPath(a.path),
      sandboxPath: a.path,
      mimeType: mimeForPath(a.path),
      previewUrl: `/api/sandbox/files/content?path=${enc}&raw=1`,
      downloadUrl: `/api/sandbox/files/content?path=${enc}&raw=1&download=1`,
      createdAt: nowIso()
    };
    if (typeof a.sizeBytes === 'number') art.sizeBytes = a.sizeBytes;
    if (this.closed) return art;
    this.store.createArtifact(art);
    this.broadcast({ type: 'artifact.created', artifact: art });
    return art;
  }

  private finalizeRun(run: ActiveRun, outcome: ChildOutcome): void {
    if (run.finalized) return;
    run.finalized = true;
    const task = run.task;
    task.completedAt = nowIso();
    if (outcome.status === 'completed') {
      task.status = 'completed';
      task.finalSummary = outcome.summary;
    } else if (outcome.status === 'cancelled') {
      task.status = 'cancelled';
      task.error = outcome.abortReason === 'restart' ? 'Restarted with updated requirements' : outcome.error ?? 'Cancelled';
    } else {
      task.status = 'failed';
      task.error = outcome.error ?? 'Unknown error';
    }
    const isCurrent = this.active.get(run.sessionId) === run;
    if (isCurrent) this.active.delete(run.sessionId);
    if (this.closed) return;
    this.persistTask(task);

    if (outcome.status === 'completed') {
      const artifacts = this.store.listArtifacts({ taskRunId: task.id });
      let content = outcome.summary;
      const missing = artifacts.filter((a) => !content.includes(a.sandboxPath));
      if (missing.length) {
        content += `\n\n**已交付产物**\n${missing.map((a) => `- [${a.title}](${a.previewUrl}) · \`${a.sandboxPath}\``).join('\n')}`;
      }
      this.addMessage({ sessionId: run.sessionId, role: 'assistant', channel: 'child_executor', content, taskRunId: task.id });
    } else if (outcome.status === 'failed') {
      this.addMessage({
        sessionId: run.sessionId,
        role: 'assistant',
        channel: 'child_executor',
        content: `⚠️ 这个任务没能完成：${truncateEnd(task.error ?? '', 400)}\n\n你可以告诉我如何调整，我再试一次。`,
        taskRunId: task.id
      });
    }

    if (isCurrent) {
      this.setRunState(run.sessionId, outcome.status === 'failed' ? 'error' : 'idle', null);
    }

    if (run.automationId) {
      const outcomeText =
        outcome.status === 'completed'
          ? `completed: ${truncateEnd(outcome.summary, 200)}`
          : `${outcome.status}: ${truncateEnd(task.error ?? '', 200)}`;
      this.store.updateAutomation(run.automationId, { lastOutcome: outcomeText });
    }

    if (outcome.status === 'completed' && this.opts.autoMemoryExtraction) {
      this.track(this.extractTaskMemories(run).catch(() => []));
    }
  }

  private async extractTaskMemories(run: ActiveRun): Promise<MemoryRecord[]> {
    const recentUser = this.store
      .listMessages(run.sessionId, 12)
      .filter((m) => m.channel === 'user')
      .slice(-4)
      .map((m) => m.content);
    const created = await extractMemories({
      llm: this.llm,
      model: this.config.parentModel,
      store: this.store,
      sessionId: run.sessionId,
      transcript: {
        userMessages: recentUser,
        goal: run.task.goal,
        steers: run.task.steerHistory,
        summary: run.task.finalSummary ?? ''
      }
    });
    for (const m of created) this.broadcast({ type: 'memory.updated', memory: m });
    return created;
  }

  /** Live steering: inject into the running loop, or abort + restart with the updated goal. */
  steerActiveTask(sessionId: string, directive: string, mode: 'inject' | 'restart'): TaskRunRecord | null {
    const run = this.active.get(sessionId);
    const d = directive.trim();
    if (!run || run.finalized || run.task.status !== 'running' || !d) return null;
    if (mode === 'restart') {
      run.task.steerHistory.push(d);
      const steers = [...run.task.steerHistory];
      this.active.delete(sessionId);
      run.controller.abort(new TaskAbortError('restart'));
      this.finalizeRun(run, { status: 'cancelled', summary: '', iterations: 0, abortReason: 'restart' });
      return this.dispatchChildTask(sessionId, {
        ...run.spec,
        steers,
        context: [run.spec.context, `（此任务因用户中途修改需求而重新开始；上一轮已在工作区留下的文件可以复用。）`].filter(Boolean).join('\n')
      });
    }
    run.steerQueue.push(d);
    run.task.steerHistory.push(d);
    this.persistTask(run.task);
    this.setRunState(sessionId, 'steering');
    return run.task;
  }

  /** Cancel the running child task (Stop button / user request). Converges state immediately. */
  cancelActive(
    sessionId: string,
    reason: 'stop' | 'shutdown' | 'deleted' = 'stop',
    opts: { announce?: boolean } = {}
  ): TaskRunRecord | null {
    const run = this.active.get(sessionId);
    if (!run) return null;
    this.active.delete(sessionId);
    run.controller.abort(new TaskAbortError(reason));
    for (const a of run.task.actions) {
      if (a.status === 'running') {
        a.status = 'failed';
        a.outputPreview = `${a.outputPreview ?? ''}\n[已中止]`.trim();
        a.completedAt = nowIso();
        if (!this.closed) this.broadcast({ type: 'action.updated', action: { ...a } });
      }
    }
    this.finalizeRun(run, { status: 'cancelled', summary: '', iterations: 0, abortReason: reason, error: reason === 'stop' ? 'Stopped by user' : `Task ${reason}` });
    if (reason !== 'deleted' && !this.closed) {
      this.setRunState(sessionId, 'idle', null);
      if (opts.announce !== false) {
        this.addMessage({
          sessionId,
          role: 'system',
          channel: 'child_executor',
          content: `⏹ 已停止任务：${truncateEnd(run.task.goal, 120)}`,
          taskRunId: run.task.id
        });
      }
    }
    return run.task;
  }

  stopSession(sessionId: string): { ok: true; cancelledTaskId: string | null } {
    if (!this.store.getSession(sessionId)) throw new SessionNotFoundError(sessionId);
    this.bumpStopEpoch(sessionId);
    this.abortParent(sessionId);
    const t = this.cancelActive(sessionId, 'stop');
    this.setRunState(sessionId, 'idle', null);
    return { ok: true, cancelledTaskId: t?.id ?? null };
  }

  // ------------------------------------------------------------------ memory / goals / automations

  saveMemory(input: { category: MemoryRecord['category']; content: string; pinned?: boolean; sourceSessionId?: string | null }): {
    memory: MemoryRecord;
    created: boolean;
  } {
    const content = input.content.trim();
    if (!content) throw new ValidationError('memory content must be non-empty');
    const norm = (s: string) => s.replace(/[\s，。,.!！?？;；:："'“”]/g, '').toLowerCase();
    const dup = this.store.searchMemories(content, 5).find((m) => norm(m.content) === norm(content));
    if (dup) {
      const updated = input.pinned && !dup.pinned ? this.store.updateMemory(dup.id, { pinned: true })! : dup;
      return { memory: updated, created: false };
    }
    const memory = this.store.createMemory({ ...input, content });
    this.broadcast({ type: 'memory.updated', memory });
    return { memory, created: true };
  }

  updateMemory(id: string, patch: Partial<Pick<MemoryRecord, 'content' | 'category' | 'pinned'>>): MemoryRecord | null {
    const m = this.store.updateMemory(id, patch);
    if (m) this.broadcast({ type: 'memory.updated', memory: m });
    return m;
  }

  createGoal(input: { title: string; description?: string }): GoalRecord {
    if (!input.title.trim()) throw new ValidationError('title is required');
    return this.store.createGoal(input);
  }

  createAutomation(input: { name: string; cronExpression: string; prompt: string; targetSessionId?: string; enabled?: boolean }): AutomationRecord {
    if (!input.name.trim()) throw new ValidationError('name is required');
    if (!input.prompt.trim()) throw new ValidationError('prompt is required');
    if (!isValidCron(input.cronExpression)) throw new ValidationError(`Invalid cron expression: ${input.cronExpression}`);
    const target = input.targetSessionId && this.store.getSession(input.targetSessionId) ? input.targetSessionId : MAIN_SESSION_ID;
    const a = this.store.createAutomation({ ...input, targetSessionId: target });
    if (this.opts.enableCron !== false) this.scheduler.upsert(a);
    return a;
  }

  updateAutomation(
    id: string,
    patch: Partial<Pick<AutomationRecord, 'name' | 'cronExpression' | 'prompt' | 'enabled' | 'targetSessionId'>>
  ): AutomationRecord | null {
    if (patch.cronExpression !== undefined && !isValidCron(patch.cronExpression)) {
      throw new ValidationError(`Invalid cron expression: ${patch.cronExpression}`);
    }
    if (patch.targetSessionId !== undefined && !this.store.getSession(patch.targetSessionId)) {
      throw new ValidationError(`Unknown target session: ${patch.targetSessionId}`);
    }
    const a = this.store.updateAutomation(id, patch);
    if (a && this.opts.enableCron !== false) this.scheduler.upsert(a);
    return a;
  }

  deleteAutomation(id: string): boolean {
    this.scheduler.unschedule(id);
    return this.store.deleteAutomation(id);
  }

  /** Fire an automation: leaves a trace message in the target session and dispatches a child task. */
  async triggerAutomation(id: string): Promise<{ ok: boolean; outcome: string; taskId: string | null }> {
    if (this.closed) return { ok: false, outcome: 'shutdown', taskId: null };
    const a = this.store.getAutomation(id);
    if (!a) return { ok: false, outcome: 'not found', taskId: null };
    void this.sandbox.ensureReady().catch(() => {});
    const sessionId = this.store.getSession(a.targetSessionId) ? a.targetSessionId : MAIN_SESSION_ID;
    const now = nowIso();
    this.addMessage({
      sessionId,
      role: 'user',
      channel: 'automation',
      content: `⏰ 定时任务「${a.name}」触发（${a.cronExpression}）：\n${a.prompt}`
    });
    if (this.active.has(sessionId)) {
      const outcome = 'skipped: target session busy';
      this.store.updateAutomation(id, { lastRunAt: now, lastOutcome: outcome });
      this.addMessage({
        sessionId,
        role: 'system',
        channel: 'automation',
        content: `定时任务「${a.name}」本次跳过：会话中已有任务在执行。`
      });
      return { ok: false, outcome, taskId: null };
    }
    const task = this.dispatchChildTask(sessionId, {
      goal: a.prompt,
      context: `此任务由定时任务「${a.name}」（cron: ${a.cronExpression}）在 ${now} 自动触发，用户当前可能不在线，请独立完成并给出清晰的交付总结。`,
      automationId: a.id
    });
    this.store.updateAutomation(id, { lastRunAt: now, lastOutcome: `running: ${task.id}` });
    return { ok: true, outcome: 'dispatched', taskId: task.id };
  }

  // ------------------------------------------------------------------ lifecycle

  /** Resolve once no parent turn, child run or background job is in flight (tests & graceful shutdown). */
  async waitForIdle(timeoutMs = 60_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pending = [...this.background, ...[...this.active.values()].map((r) => r.done)];
      if (!pending.length) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((r) => {
          timer = setTimeout(r, Math.max(10, deadline - Date.now()));
          timer.unref?.();
        })
      ]);
      if (timer) clearTimeout(timer);
    }
    return this.background.size === 0 && this.active.size === 0;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.scheduler.stopAll();
    for (const sid of [...this.parentAborts.keys()]) this.abortParent(sid);
    for (const sid of [...this.active.keys()]) this.cancelActive(sid, 'shutdown', { announce: false });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.background]),
      new Promise((r) => {
        timer = setTimeout(r, 1500);
        timer.unref?.();
      })
    ]);
    if (timer) clearTimeout(timer);
    this.closed = true;
    this.hub.close();
    this.store.close();
  }
}
