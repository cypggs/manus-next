import path from 'node:path';
import type { ArtifactRecord, TaskPlanStep, TaskRunRecord, ToolActionFrame, ToolCategory } from '@manus-next/shared';
import type { SandboxService } from '../contracts.js';
import type { LlmClient, LlmMessage, LlmToolCall } from './llm.js';
import { buildSteerMessage } from './prompts.js';
import { CHILD_TOOL_SPECS } from './tools.js';
import {
  bool,
  errorMessage,
  newId,
  nowIso,
  optNum,
  optStr,
  parseToolArgs,
  resolveSandboxPath,
  shellQuote,
  str,
  truncateEnd,
  truncateMiddle
} from './util.js';

export class TaskAbortError extends Error {
  constructor(public readonly reason: 'stop' | 'restart' | 'shutdown' | 'deleted') {
    super(`Task aborted (${reason})`);
    this.name = 'TaskAbortError';
  }
}

/** Live handle for a running child task; the engine owns it and mutates `steerQueue`. */
export interface ChildRunHandle {
  task: TaskRunRecord;
  controller: AbortController;
  steerQueue: string[];
}

export interface ChildExecutorDeps {
  llm: LlmClient;
  sandbox: SandboxService;
  model: string;
  maxIterations: number;
  cwd: string;
  systemPrompt: string;
  taskMessage: string;
  handle: ChildRunHandle;
  onTaskChanged(task: TaskRunRecord): void;
  onAction(frame: ToolActionFrame, task: TaskRunRecord): void;
  onArtifact(input: { path: string; title: string; kind?: ArtifactRecord['kind']; sizeBytes?: number }): ArtifactRecord;
  onSteerConsumed(directives: string[]): void;
  /** Optional hook to observe every LLM request (tests use it to assert the wire invariant). */
  onLlmRequest?(messages: LlmMessage[]): void;
}

export interface ChildOutcome {
  status: 'completed' | 'failed' | 'cancelled';
  summary: string;
  error?: string;
  iterations: number;
  abortReason?: TaskAbortError['reason'];
}

interface ToolResult {
  ok: boolean;
  output: string;
  screenshotUrl?: string | null;
  targetRef?: string | null;
}

const TOOL_CATEGORY: Record<string, ToolCategory> = {
  update_plan: 'plan',
  sandbox_bash: 'bash',
  sandbox_read_file: 'file',
  sandbox_write_file: 'file',
  sandbox_edit_file: 'file',
  sandbox_list_files: 'file',
  sandbox_browser: 'browser',
  sandbox_desktop: 'desktop',
  register_artifact: 'artifact'
};

const PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed', 'skipped', 'failed']);
const LOOP_WARN_AT = 3;
const LOOP_FAIL_AT = 5;

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

/**
 * Child Agent (Executor Channel): autonomous Plan-Act-Verify tool loop inside the shared sandbox.
 * Before every LLM turn it drains the live `steerQueue` so mid-run user directives take effect
 * on the very next reasoning step.
 */
export class ChildExecutor {
  private sandboxPrepared = false;
  private readonly messages: LlmMessage[];
  private lastSig = '';
  private sigRepeat = 0;

  constructor(private readonly d: ChildExecutorDeps) {
    this.messages = [
      { role: 'system', content: d.systemPrompt },
      { role: 'user', content: d.taskMessage }
    ];
  }

  get task(): TaskRunRecord {
    return this.d.handle.task;
  }

  /** Exposed for tests: the exact running conversation. */
  get history(): LlmMessage[] {
    return this.messages;
  }

  private get signal(): AbortSignal {
    return this.d.handle.controller.signal;
  }

  private checkAbort(): void {
    if (this.signal.aborted) throw this.signal.reason ?? new TaskAbortError('stop');
  }

  private drainSteer(): boolean {
    const q = this.d.handle.steerQueue;
    if (!q.length) return false;
    const directives = q.splice(0, q.length);
    for (const d of directives) this.messages.push({ role: 'user', content: buildSteerMessage(d) });
    this.d.onSteerConsumed(directives);
    return true;
  }

  private async callLlm(withTools: boolean) {
    this.d.onLlmRequest?.(this.messages);
    return this.d.llm.complete(
      {
        model: this.d.model,
        messages: this.messages,
        tools: CHILD_TOOL_SPECS,
        toolChoice: withTools ? 'auto' : 'none',
        temperature: 0.3
      },
      { signal: this.signal }
    );
  }

  async run(): Promise<ChildOutcome> {
    let iterations = 0;
    try {
      while (iterations < this.d.maxIterations) {
        this.checkAbort();
        this.drainSteer();
        iterations += 1;
        const res = await this.callLlm(true);
        this.checkAbort();

        if (res.tool_calls.length === 0) {
          // A steer may have arrived while the model was producing its final answer — keep going.
          if (this.d.handle.steerQueue.length) {
            this.messages.push({ role: 'assistant', content: res.content || '（已完成上一阶段）' });
            continue;
          }
          return this.finish(res.content, iterations);
        }

        // DeepSeek V4 invariant: assistant tool_calls turns carry reasoning_content verbatim.
        this.messages.push({
          role: 'assistant',
          content: res.content ?? '',
          reasoning_content: res.reasoning_content ?? '',
          tool_calls: res.tool_calls
        });

        let loopWarning: string | null = null;
        for (const call of res.tool_calls) {
          if (this.signal.aborted) {
            this.messages.push({ role: 'tool', tool_call_id: call.id, content: 'Skipped: task aborted.' });
            continue;
          }
          const output = await this.executeTool(call);
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: output });
          const sig = `${call.function.name}:${call.function.arguments}`;
          if (call.function.name !== 'update_plan') {
            if (sig === this.lastSig) this.sigRepeat += 1;
            else {
              this.lastSig = sig;
              this.sigRepeat = 1;
            }
            if (this.sigRepeat >= LOOP_FAIL_AT) {
              throw new Error(`Loop detected: "${call.function.name}" repeated ${this.sigRepeat} times with identical arguments`);
            }
            if (this.sigRepeat >= LOOP_WARN_AT) {
              loopWarning = `⚠️ 系统检测：你已连续 ${this.sigRepeat} 次以完全相同的参数调用 ${call.function.name}。请停止重复，分析原因并换一种方法，或在已满足目标时直接输出交付总结。`;
            }
          }
        }
        this.checkAbort();
        if (loopWarning) this.messages.push({ role: 'user', content: loopWarning });
      }

      // Iteration budget exhausted: ask for a final summary without tools.
      this.checkAbort();
      this.drainSteer();
      this.messages.push({
        role: 'user',
        content: `已达到本任务的最大工具迭代次数（${this.d.maxIterations}）。请不要再调用工具，直接输出交付总结，并如实说明尚未完成的部分。`
      });
      const final = await this.callLlm(false);
      return this.finish(final.content || '已达到最大迭代次数，任务部分完成。', iterations);
    } catch (err) {
      if (this.signal.aborted) {
        const reason = this.signal.reason instanceof TaskAbortError ? this.signal.reason.reason : 'stop';
        return { status: 'cancelled', summary: '', iterations, abortReason: reason, error: `Task ${reason}` };
      }
      return { status: 'failed', summary: '', iterations, error: errorMessage(err) };
    }
  }

  private finish(content: string, iterations: number): ChildOutcome {
    const task = this.task;
    let changed = false;
    task.planSteps = task.planSteps.map((s) => {
      if (s.status === 'in_progress') {
        changed = true;
        return { ...s, status: 'completed' };
      }
      return s;
    });
    if (changed) this.d.onTaskChanged(task);
    const summary = content.trim() || '任务已完成。';
    return { status: 'completed', summary, iterations };
  }

  // --------------------------------------------------------------------------- tools

  private currentStepId(): string | null {
    return this.task.planSteps.find((s) => s.status === 'in_progress')?.id ?? null;
  }

  private labelFor(name: string, a: Record<string, unknown>): string {
    switch (name) {
      case 'update_plan':
        return `更新计划（${Array.isArray(a.steps) ? a.steps.length : 0} 步）`;
      case 'sandbox_bash':
        return `执行命令：${truncateEnd(str(a.command), 100)}`;
      case 'sandbox_read_file':
        return `读取文件 ${str(a.path)}`;
      case 'sandbox_write_file':
        return `写入文件 ${str(a.path)}`;
      case 'sandbox_edit_file':
        return `编辑文件 ${str(a.path)}`;
      case 'sandbox_list_files':
        return `浏览目录 ${str(a.path) || this.d.cwd}`;
      case 'sandbox_browser':
        return a.action === 'navigate' ? `浏览器打开 ${str(a.url)}` : `浏览器 ${str(a.action)}${a.selector ? ` ${str(a.selector)}` : ''}`;
      case 'sandbox_desktop':
        return `桌面操作 ${str(a.action)}${a.text ? ` "${truncateEnd(str(a.text), 40)}"` : ''}${a.key ? ` ${str(a.key)}` : ''}`;
      case 'register_artifact':
        return `交付产物 ${str(a.title) || str(a.path)}`;
      default:
        return name;
    }
  }

  private async executeTool(call: LlmToolCall): Promise<string> {
    const name = call.function.name;
    const args = parseToolArgs(call.function.arguments);
    const frame: ToolActionFrame = {
      id: newId('act'),
      taskRunId: this.task.id,
      sessionId: this.task.sessionId,
      stepId: this.currentStepId(),
      category: TOOL_CATEGORY[name] ?? 'bash',
      toolName: name,
      label: this.labelFor(name, args),
      status: 'running',
      inputPreview: truncateEnd(JSON.stringify(args), 600),
      startedAt: nowIso(),
      completedAt: null
    };
    this.d.onAction(frame, this.task);
    let result: ToolResult;
    try {
      if ('__raw' in args) {
        result = { ok: false, output: `ERROR: tool arguments were not valid JSON: ${truncateEnd(str(args.__raw), 300)}` };
      } else {
        result = await this.runTool(name, args, frame);
      }
    } catch (err) {
      if (this.signal.aborted) {
        frame.status = 'failed';
        frame.outputPreview = '已中止';
        frame.completedAt = nowIso();
        this.d.onAction(frame, this.task);
        throw err;
      }
      result = { ok: false, output: `ERROR: ${errorMessage(err)}` };
    }
    frame.status = result.ok ? 'completed' : 'failed';
    frame.outputPreview = truncateMiddle(result.output, 2000);
    if (result.screenshotUrl !== undefined) frame.screenshotUrl = result.screenshotUrl;
    if (result.targetRef !== undefined) frame.targetRef = result.targetRef;
    frame.completedAt = nowIso();
    if (name === 'update_plan') frame.stepId = this.currentStepId();
    this.d.onAction(frame, this.task);
    return truncateMiddle(result.output, 12_000);
  }

  private async prepareSandbox(): Promise<void> {
    if (this.sandboxPrepared) return;
    this.sandboxPrepared = true;
    try {
      if (this.d.sandbox.getInfo().status !== 'ready') await raceAbort(this.d.sandbox.ensureReady(), this.signal);
    } catch (err) {
      if (this.signal.aborted) throw err;
      /* surface errors through the actual tool call instead */
    }
    try {
      await raceAbort(this.d.sandbox.execCommand(`mkdir -p ${shellQuote(this.d.cwd)}`, { timeoutMs: 20_000, signal: this.signal }), this.signal);
    } catch (err) {
      if (this.signal.aborted) throw err;
    }
  }

  private async runTool(name: string, a: Record<string, unknown>, frame: ToolActionFrame): Promise<ToolResult> {
    const sb = this.d.sandbox;
    const sig = this.signal;
    switch (name) {
      case 'update_plan':
        return this.updatePlan(a);

      case 'sandbox_bash': {
        const command = str(a.command).trim();
        if (!command) return { ok: false, output: 'ERROR: command is required' };
        await this.prepareSandbox();
        const cwd = a.cwd ? resolveSandboxPath(str(a.cwd), this.d.cwd) : this.d.cwd;
        const timeoutSec = Math.min(Math.max(optNum(a.timeoutSeconds) ?? 120, 1), 900);
        let live = '';
        let lastFlush = 0;
        const flush = (force = false) => {
          const t = Date.now();
          if (!force && t - lastFlush < 400) return;
          lastFlush = t;
          frame.outputPreview = truncateMiddle(live, 2000);
          this.d.onAction(frame, this.task);
        };
        const r = await raceAbort(
          sb.execCommand(command, {
            cwd,
            timeoutMs: timeoutSec * 1000,
            signal: sig,
            onStdout: (c) => {
              live += c;
              flush();
            },
            onStderr: (c) => {
              live += c;
              flush();
            }
          }),
          sig
        );
        const parts = [`exit_code: ${r.exitCode}`];
        if (r.stdout) parts.push(`--- stdout ---\n${truncateMiddle(r.stdout, 8000)}`);
        if (r.stderr) parts.push(`--- stderr ---\n${truncateMiddle(r.stderr, 4000)}`);
        if (!r.stdout && !r.stderr) parts.push('(no output)');
        return { ok: r.exitCode === 0, output: parts.join('\n'), targetRef: cwd };
      }

      case 'sandbox_read_file': {
        const p = resolveSandboxPath(str(a.path), this.d.cwd);
        await this.prepareSandbox();
        const f = await raceAbort(sb.readFile(p), sig);
        const textual = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml))/.test(f.mimeType) || !f.bytes.includes(0);
        if (!textual) return { ok: true, output: `${p}: binary file (${f.mimeType}, ${f.sizeBytes} bytes)`, targetRef: p };
        const max = Math.min(optNum(a.maxChars) ?? 20_000, 60_000);
        const content = f.content.length > max ? `${f.content.slice(0, max)}\n…[truncated, ${f.content.length} chars total]` : f.content;
        return { ok: true, output: content || '(empty file)', targetRef: p };
      }

      case 'sandbox_write_file': {
        const p = resolveSandboxPath(str(a.path), this.d.cwd);
        const content = str(a.content);
        await this.prepareSandbox();
        let r: { path: string; sizeBytes: number };
        try {
          r = await raceAbort(sb.writeFile(p, content), sig);
        } catch (err) {
          if (sig.aborted) throw err;
          await raceAbort(sb.execCommand(`mkdir -p ${shellQuote(path.posix.dirname(p))}`, { timeoutMs: 20_000, signal: sig }), sig);
          r = await raceAbort(sb.writeFile(p, content), sig);
        }
        return { ok: true, output: `Wrote ${r.sizeBytes || Buffer.byteLength(content)} bytes to ${p}`, targetRef: p };
      }

      case 'sandbox_edit_file': {
        const p = resolveSandboxPath(str(a.path), this.d.cwd);
        const oldStr = str(a.old_str);
        const newStr = str(a.new_str);
        if (!oldStr) return { ok: false, output: 'ERROR: old_str must be non-empty' };
        await this.prepareSandbox();
        const f = await raceAbort(sb.readFile(p), sig);
        const count = f.content.split(oldStr).length - 1;
        if (count === 0) return { ok: false, output: `ERROR: old_str not found in ${p}`, targetRef: p };
        const all = bool(a.replace_all);
        if (count > 1 && !all) {
          return { ok: false, output: `ERROR: old_str matches ${count} times in ${p}; add more context or set replace_all`, targetRef: p };
        }
        const next = all ? f.content.split(oldStr).join(newStr) : f.content.replace(oldStr, () => newStr);
        await raceAbort(sb.writeFile(p, next), sig);
        return { ok: true, output: `Edited ${p} (${all ? count : 1} replacement${(all ? count : 1) > 1 ? 's' : ''})`, targetRef: p };
      }

      case 'sandbox_list_files': {
        const p = resolveSandboxPath(str(a.path) || this.d.cwd, this.d.cwd);
        await this.prepareSandbox();
        const entries = await raceAbort(sb.listFiles(p), sig);
        const lines = entries
          .slice(0, 300)
          .map((e) => (e.isDirectory ? `d  ${e.name}/` : `f  ${e.name}  (${e.sizeBytes} B)`));
        if (entries.length > 300) lines.push(`… ${entries.length - 300} more`);
        return { ok: true, output: lines.length ? `${p}:\n${lines.join('\n')}` : `${p}: (empty)`, targetRef: p };
      }

      case 'sandbox_browser': {
        await this.prepareSandbox();
        const action = str(a.action, 'screenshot') as 'navigate';
        const r = await raceAbort(
          sb.browserAction({
            action,
            url: optStr(a.url),
            selector: optStr(a.selector),
            text: optStr(a.text),
            pressEnter: typeof a.pressEnter === 'boolean' ? a.pressEnter : undefined,
            direction: a.direction === 'up' || a.direction === 'down' ? a.direction : undefined,
            amount: optNum(a.amount),
            script: optStr(a.script)
          }),
          sig
        );
        const out = {
          ok: r.ok,
          url: r.url,
          title: r.title,
          error: r.error,
          content: r.content ? truncateMiddle(r.content, 8000) : undefined,
          screenshot: r.screenshotUrl ? 'captured' : undefined
        };
        return { ok: r.ok, output: JSON.stringify(out, null, 1), screenshotUrl: r.screenshotUrl ?? null, targetRef: r.url ?? optStr(a.url) ?? null };
      }

      case 'sandbox_desktop': {
        await this.prepareSandbox();
        const r = await raceAbort(
          sb.desktopAction({
            action: str(a.action, 'screenshot') as 'screenshot',
            x: optNum(a.x),
            y: optNum(a.y),
            text: optStr(a.text),
            key: optStr(a.key)
          }),
          sig
        );
        return {
          ok: r.ok,
          output: JSON.stringify({ ok: r.ok, detail: r.detail, error: r.error, screenshot: r.screenshotUrl ? 'captured' : undefined }),
          screenshotUrl: r.screenshotUrl ?? null
        };
      }

      case 'register_artifact': {
        const p = resolveSandboxPath(str(a.path), this.d.cwd);
        const title = str(a.title) || path.posix.basename(p);
        await this.prepareSandbox();
        let sizeBytes: number | undefined;
        try {
          const entries = await raceAbort(sb.listFiles(path.posix.dirname(p)), sig);
          const hit = entries.find((e) => e.path === p || e.name === path.posix.basename(p));
          if (!hit) return { ok: false, output: `ERROR: ${p} does not exist; create it before registering`, targetRef: p };
          if (hit.isDirectory) return { ok: false, output: `ERROR: ${p} is a directory; register a file`, targetRef: p };
          sizeBytes = hit.sizeBytes;
        } catch (err) {
          if (sig.aborted) throw err;
        }
        const kind = optStr(a.kind) as ArtifactRecord['kind'] | undefined;
        const art = this.d.onArtifact({ path: p, title, kind, sizeBytes });
        return { ok: true, output: `Registered artifact "${art.title}" (${art.kind}) → preview ${art.previewUrl}`, targetRef: p };
      }

      default:
        return { ok: false, output: `ERROR: unknown tool "${name}"` };
    }
  }

  private updatePlan(a: Record<string, unknown>): ToolResult {
    const raw = Array.isArray(a.steps) ? a.steps : [];
    if (!raw.length) return { ok: false, output: 'ERROR: steps must be a non-empty array' };
    const steps: TaskPlanStep[] = raw.slice(0, 20).map((s, i) => {
      const o = (s && typeof s === 'object' ? s : { title: String(s) }) as Record<string, unknown>;
      const status = PLAN_STATUSES.has(str(o.status)) ? (str(o.status) as TaskPlanStep['status']) : 'pending';
      const step: TaskPlanStep = { id: `${this.task.id}_s${i}`, index: i, title: truncateEnd(str(o.title) || `步骤 ${i + 1}`, 160), status };
      if (o.summary) step.summary = truncateEnd(str(o.summary), 300);
      return step;
    });
    this.task.planSteps = steps;
    this.d.onTaskChanged(this.task);
    const cur = steps.find((s) => s.status === 'in_progress');
    const done = steps.filter((s) => s.status === 'completed').length;
    return { ok: true, output: `Plan updated: ${done}/${steps.length} completed${cur ? `; current: ${cur.title}` : ''}` };
  }
}
