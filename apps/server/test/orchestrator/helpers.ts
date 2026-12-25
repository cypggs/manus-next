import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { RequestHandler } from 'express';
import type {
  ArtifactRecord,
  RealtimeEvent,
  SharedSandboxInfo,
  WorkspaceFileEntry
} from '@manus-next/shared';
import type { AppConfig } from '../../src/config.js';
import type {
  SandboxBrowserActionInput,
  SandboxBrowserActionResult,
  SandboxDesktopActionInput,
  SandboxDesktopActionResult,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxService
} from '../../src/contracts.js';
import { mimeForPath } from '../../src/orchestrator/util.js';
import type { LlmCallOptions, LlmClient, LlmRequest, LlmResult } from '../../src/orchestrator/llm.js';
import { OrchestratorEngine, type OrchestratorOptions } from '../../src/orchestrator/engine.js';
import { registerOrchestratorRoutes } from '../../src/orchestrator/routes.js';

export function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'manus-next-orch-test-'));
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    publicOrigin: 'http://127.0.0.1:0',
    webDistDir: path.join(dataDir, 'web-dist'),
    deepseekApiKey: '',
    deepseekBaseUrl: 'https://api.deepseek.com/v1',
    parentModel: 'deepseek-flash',
    childModel: 'deepseek-flash',
    childProModel: 'deepseek-v4-pro',
    e2bApiKey: '',
    e2bTemplateId: '1m877plubp9cscbsejcd',
    e2bTemplateName: 'manus-lab-desktop-037237',
    sandboxTimeoutMs: 3_600_000,
    sandboxIdleTimeoutMs: 600_000,
    ...overrides
  };
}

export function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  let last: T | undefined;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out (${opts.label ?? 'condition'}) after ${opts.timeoutMs ?? 10_000}ms; last=${JSON.stringify(last)?.slice(0, 500)}`);
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 50));
  }
}

// ---------------------------------------------------------------------------- FakeSandbox

export interface FakeSandboxHooks {
  onExec?: (command: string, options?: SandboxExecOptions) => Promise<SandboxExecResult | undefined> | SandboxExecResult | undefined;
}

/** In-memory SandboxService with realistic file semantics and optional command hooks. */
export class FakeSandbox implements SandboxService {
  files = new Map<string, string>();
  execLog: Array<{ command: string; cwd?: string }> = [];
  browserLog: SandboxBrowserActionInput[] = [];
  desktopLog: SandboxDesktopActionInput[] = [];
  ensureReadyCalls = 0;
  infoStatus: SharedSandboxInfo['status'] = 'ready';
  private listeners = new Set<(info: SharedSandboxInfo) => void>();
  private infoCache: SharedSandboxInfo;

  constructor(public hooks: FakeSandboxHooks = {}) {
    this.infoCache = {
      status: 'ready',
      sandboxId: 'fake-sandbox-shared-01',
      templateId: '1m877plubp9cscbsejcd',
      templateName: 'manus-lab-desktop-037237',
      workspaceRoot: '/home/user/workspace',
      desktopReady: true,
      terminalReady: true,
      browserCdpReady: true,
      desktopEmbedUrl: '/api/computer/desktop/desktop.html',
      terminalEmbedUrl: '/api/computer/terminal/',
      latestScreenshotUrl: '/api/sandbox/screenshots/latest.png',
      uptimeSeconds: 42,
      lastActiveAt: new Date().toISOString()
    };
  }

  getInfo(): SharedSandboxInfo {
    return { ...this.infoCache, status: this.infoStatus };
  }

  async ensureReady(): Promise<SharedSandboxInfo> {
    this.ensureReadyCalls += 1;
    this.infoStatus = 'ready';
    return this.getInfo();
  }

  async restartServices(): Promise<SharedSandboxInfo> {
    return this.getInfo();
  }

  private norm(p: string): string {
    return path.posix.resolve('/home/user/workspace', p);
  }

  private childrenOf(dir: string): WorkspaceFileEntry[] {
    const normDir = this.norm(dir);
    const prefix = normDir.endsWith('/') ? normDir : `${normDir}/`;
    const dirs = new Set<string>();
    const entries: WorkspaceFileEntry[] = [];
    for (const [filePath, content] of this.files) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        dirs.add(rest.slice(0, slash));
      } else {
        entries.push({
          name: rest,
          path: filePath,
          isDirectory: false,
          sizeBytes: Buffer.byteLength(content),
          modifiedAt: new Date().toISOString()
        });
      }
    }
    for (const d of dirs) {
      entries.push({ name: d, path: `${prefix}${d}`, isDirectory: true, sizeBytes: 0, modifiedAt: new Date().toISOString() });
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  async execCommand(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult> {
    const cwd = options?.cwd ?? '/home/user/workspace';
    this.execLog.push({ command, cwd });
    if (this.hooks.onExec) {
      const custom = await this.hooks.onExec(command, options);
      if (custom) return custom;
    }
    const result = this.simulateShell(command.trim(), cwd);
    options?.onStdout?.(result.stdout);
    if (result.stderr) options?.onStderr?.(result.stderr);
    return result;
  }

  private simulateShell(command: string, cwd: string): SandboxExecResult {
    if (command.includes(' && ') || command.includes(';')) {
      const segments = command.split(/\s*(?:&&|;)+\s*/).map((s) => s.trim()).filter(Boolean);
      let out = '';
      for (const part of segments) {
        const r = this.simulateShell(part, cwd);
        if (r.stdout) out += (out && !out.endsWith('\n') ? '\n' : '') + r.stdout;
        if (r.exitCode !== 0) return { exitCode: r.exitCode, stdout: out, stderr: r.stderr };
      }
      return { exitCode: 0, stdout: out, stderr: '' };
    }
    const clean = command.trim().replace(/\s*>\s*\/dev\/null$/, '').replace(/\s+2>&1$/, '');
    if (!clean || clean.startsWith('mkdir')) return { exitCode: 0, stdout: '', stderr: '' };
    if (clean === 'pwd') return { exitCode: 0, stdout: cwd, stderr: '' };
    const echoPlain = clean.match(/^echo\s+(.+)$/);
    if (echoPlain && !echoPlain[1].includes('>')) {
      return { exitCode: 0, stdout: echoPlain[1].replace(/^['"]|['"]$/g, ''), stderr: '' };
    }
    const writeMatch = clean.match(/^echo\s+['"]?([^'"]*)['"]?\s*>\s*(\S+)$/);
    if (writeMatch) {
      const p = path.posix.resolve(cwd, writeMatch[2]);
      this.files.set(p, writeMatch[1]);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    const catMatch = clean.match(/^cat\s+(\S+)$/);
    if (catMatch) {
      const p = path.posix.resolve(cwd, catMatch[1]);
      const content = this.files.get(p);
      return content !== undefined
        ? { exitCode: 0, stdout: content, stderr: '' }
        : { exitCode: 1, stdout: '', stderr: `cat: ${p}: No such file or directory` };
    }
    const headTail = clean.match(/^(head|tail)(?:\s+-n\s*\d+|\s+-\d+)?\s+(\S+)$/);
    if (headTail) {
      const p = path.posix.resolve(cwd, headTail[2]);
      const content = this.files.get(p);
      if (content === undefined) return { exitCode: 1, stdout: '', stderr: `${headTail[1]}: ${p}: No such file` };
      const lines = content.split('\n');
      const sliced = headTail[1] === 'head' ? lines.slice(0, 10) : lines.slice(-10);
      return { exitCode: 0, stdout: sliced.join('\n'), stderr: '' };
    }
    const grepMatch = clean.match(/^grep\s+((?:-[a-zA-Z]+\s+)*)['"]?(.+?)['"]?\s+(\S+)$/);
    if (grepMatch) {
      const flags = grepMatch[1] ?? '';
      const pattern = grepMatch[2].replace(/^['"]|['"]$/g, '');
      const p = path.posix.resolve(cwd, grepMatch[3]);
      const content = this.files.get(p) ?? '';
      const matched = content.split('\n').filter((l) => l.includes(pattern));
      return { exitCode: matched.length ? 0 : 1, stdout: flags.includes('c') ? String(matched.length) : matched.join('\n'), stderr: '' };
    }
    const statMatch = clean.match(/^stat\s+(?:-[a-zA-Z]+\s+)*['"]?(\S+?)['"]?$/);
    if (statMatch) {
      const p = path.posix.resolve(cwd, statMatch[1]);
      const c = this.files.get(p);
      return c !== undefined
        ? { exitCode: 0, stdout: `  File: ${p}\n  Size: ${Buffer.byteLength(c)}`, stderr: '' }
        : { exitCode: 1, stdout: '', stderr: `stat: cannot statx '${p}': No such file or directory` };
    }
    const testMatch = clean.match(/^(?:test|\[)\s+(-[fs])\s+([^\]\s]+)\s*\]?/);
    if (testMatch) {
      const p = path.posix.resolve(cwd, testMatch[2]);
      const exists = testMatch[1] === '-f' ? this.files.has(p) : this.files.has(p) || this.childrenOf(p).length > 0;
      return { exitCode: exists ? 0 : 1, stdout: '', stderr: '' };
    }
    if (command.startsWith('ls')) {
      const parts = command.split(/\s+/).filter((t) => t && !t.startsWith('-'));
      const target = path.posix.resolve(cwd, parts[1] ?? '.');
      if (this.files.has(target)) {
        const size = Buffer.byteLength(this.files.get(target)!);
        return { exitCode: 0, stdout: `-rw-r--r-- 1 user user ${size} ${target}`, stderr: '' };
      }
      const entries = this.childrenOf(target);
      return { exitCode: 0, stdout: entries.map((e) => `${e.isDirectory ? 'd' : '-'} ${e.name} ${e.sizeBytes}`).join('\n') || '(empty)', stderr: '' };
    }
    if (command.startsWith('wc')) {
      const m = command.match(/(\S+)\s*$/);
      const target = m ? path.posix.resolve(cwd, m[1]) : '';
      const content = this.files.get(target);
      if (content !== undefined) return { exitCode: 0, stdout: `${Buffer.byteLength(content)} ${target}`, stderr: '' };
    }
    return { exitCode: 0, stdout: `executed: ${command.slice(0, 120)}`, stderr: '' };
  }

  async readFile(sandboxPath: string): Promise<{ content: string; bytes: Buffer; sizeBytes: number; mimeType: string }> {
    const p = this.norm(sandboxPath);
    const content = this.files.get(p);
    if (content === undefined) throw new Error(`ENOENT: no such file or directory, open '${p}'`);
    const bytes = Buffer.from(content, 'utf8');
    return { content, bytes, sizeBytes: bytes.length, mimeType: mimeForPath(p) };
  }

  async writeFile(sandboxPath: string, content: string | Buffer): Promise<{ path: string; sizeBytes: number }> {
    const p = this.norm(sandboxPath);
    const text = typeof content === 'string' ? content : content.toString('utf8');
    this.files.set(p, text);
    return { path: p, sizeBytes: Buffer.byteLength(text) };
  }

  async listFiles(dirPath = '/home/user/workspace'): Promise<WorkspaceFileEntry[]> {
    return this.childrenOf(dirPath);
  }

  async browserAction(input: SandboxBrowserActionInput): Promise<SandboxBrowserActionResult> {
    this.browserLog.push(input);
    return {
      ok: true,
      url: input.url ?? 'http://localhost:3000/',
      title: 'Fake Browser Page',
      content: 'Simulated browser page content',
      screenshotUrl: '/api/sandbox/screenshots/browser-frame.png'
    };
  }

  async desktopAction(input: SandboxDesktopActionInput): Promise<SandboxDesktopActionResult> {
    this.desktopLog.push(input);
    return { ok: true, screenshotUrl: '/api/sandbox/screenshots/desktop-frame.png', detail: `desktop ${input.action} ok` };
  }

  async captureScreenshot(): Promise<{ screenshotUrl: string; capturedAt: string }> {
    return { screenshotUrl: '/api/sandbox/screenshots/latest.png', capturedAt: new Date().toISOString() };
  }

  onStatusChange(listener: (info: SharedSandboxInfo) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerRoutes(app: express.Express): void {
    app.get('/api/sandbox/status', ((_req, res) => {
      res.json({ sandbox: this.getInfo() });
    }) as RequestHandler);
    app.get('/api/sandbox/files/content', ((_req, res) => {
      res.json({ content: 'fake', mimeType: 'text/plain' });
    }) as RequestHandler);
  }

  handleUpgrade(): boolean {
    return false;
  }

  async shutdown(): Promise<void> {
    this.listeners.clear();
  }
}

// ---------------------------------------------------------------------------- ScriptedLlm

export type ScriptedStep =
  | LlmResult
  | Partial<LlmResult>
  | ((req: LlmRequest, callIndex: number, opts?: LlmCallOptions) => LlmResult | Partial<LlmResult> | Promise<LlmResult | Partial<LlmResult>>);

export function textResult(content: string, reasoning = 'scripted reasoning'): LlmResult {
  return { content, reasoning_content: reasoning, tool_calls: [], finish_reason: 'stop' };
}

export function toolResult(calls: Array<{ name: string; args: unknown; id?: string }>, content = '', reasoning = 'scripted tool reasoning'): LlmResult {
  return {
    content,
    reasoning_content: reasoning,
    tool_calls: calls.map((c, i) => ({
      id: c.id ?? `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}_${i}`,
      type: 'function' as const,
      function: { name: c.name, arguments: JSON.stringify(c.args) }
    })),
    finish_reason: 'tool_calls'
  };
}

export class ScriptedLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  readonly optsSeen: Array<LlmCallOptions | undefined> = [];
  private steps: ScriptedStep[];
  fallback?: ScriptedStep;

  constructor(steps: ScriptedStep[], fallback?: ScriptedStep) {
    this.steps = [...steps];
    this.fallback = fallback;
  }

  push(step: ScriptedStep): void {
    this.steps.push(step);
  }

  get pendingCount(): number {
    return this.steps.length;
  }

  async complete(req: LlmRequest, opts?: LlmCallOptions): Promise<LlmResult> {
    // Deep-clone messages snapshot because callers mutate their message array across turns.
    const snapshot = JSON.parse(JSON.stringify(req)) as LlmRequest;
    this.requests.push(snapshot);
    this.optsSeen.push(opts);
    const callIndex = this.requests.length - 1;
    let step = this.steps.shift() ?? this.fallback;
    if (!step) throw new Error(`ScriptedLlm exhausted at call #${callIndex + 1} (tools: ${(req.tools ?? []).map((t) => t.function.name).join(',')})`);
    if (typeof step === 'function') step = await step(snapshot, callIndex, opts);
    const normalized: LlmResult = {
      content: step.content ?? '',
      reasoning_content: step.reasoning_content ?? '',
      tool_calls: step.tool_calls ?? [],
      finish_reason: step.finish_reason ?? ((step.tool_calls?.length ?? 0) > 0 ? 'tool_calls' : 'stop'),
      usage: step.usage,
      model: step.model ?? req.model
    };
    if (opts?.onContentDelta && normalized.content) opts.onContentDelta(normalized.content);
    return normalized;
  }
}

// ---------------------------------------------------------------------------- HTTP + SSE test harness

export interface RunningTestServer {
  baseUrl: string;
  server: http.Server;
  close: () => Promise<void>;
}

export async function startEngineHttpServer(engine: OrchestratorEngine, sandbox?: FakeSandbox): Promise<RunningTestServer> {
  const app = express();
  if (sandbox) sandbox.registerRoutes(app);
  registerOrchestratorRoutes(app, engine);
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('server failed to bind');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

export async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  pathName: string,
  body?: unknown
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${pathName}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: res.status, data };
}

export interface SseProbe {
  events: RealtimeEvent[];
  comments: string[];
  raw: string;
  close: () => void;
}

export function openSse(baseUrl: string, pathName = '/api/events'): SseProbe {
  const controller = new AbortController();
  const probe: SseProbe = {
    events: [],
    comments: [],
    raw: '',
    close: () => controller.abort()
  };
  let buffer = '';
  fetch(`${baseUrl}${pathName}`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal
  })
    .then(async (res) => {
      if (!res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        probe.raw += text;
        buffer += text;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) probe.comments.push(line);
            else if (line.startsWith('data:')) {
              try {
                probe.events.push(JSON.parse(line.slice(5).trim()) as RealtimeEvent);
              } catch {
                /* ignore partial */
              }
            }
          }
        }
      }
    })
    .catch(() => {
      /* aborted on close */
    });
  return probe;
}

export function createEngine(
  sandbox: FakeSandbox,
  llm: LlmClient,
  opts: Partial<AppConfig> = {},
  orchOpts: OrchestratorOptions = {}
): { engine: OrchestratorEngine; config: AppConfig } {
  const config = makeTestConfig(opts);
  const engine = new OrchestratorEngine({ config, sandbox }, { enableCron: false, ...orchOpts, llm });
  return { engine, config };
}

export function collectEvents(engine: OrchestratorEngine): RealtimeEvent[] {
  const list: RealtimeEvent[] = [];
  engine.hub.subscribe((e) => list.push(e));
  return list;
}
