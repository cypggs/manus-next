/**
 * LIVE dual-channel tests against the REAL DeepSeek API (`loadConfig()` -> secrets.env)
 * paired with an in-memory FakeSandboxService.
 *
 * - Enabled by default whenever DEEPSEEK_API_KEY is configured (so `npm test` exercises real
 *   multi-turn `tool_calls` + `reasoning_content` on developer machines with secrets).
 * - Automatically skipped on machines / OSS CI without secrets (`RUN_DEEPSEEK_LIVE=0` forces off).
 * - NEVER prints or persists API keys.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { DeepSeekClient, type LlmClient, type LlmRequest } from '../../src/orchestrator/llm.js';
import { OrchestratorEngine } from '../../src/orchestrator/engine.js';
import { extractMemories } from '../../src/orchestrator/memory.js';
import type { ChatMessage, TaskRunRecord } from '@manus-next/shared';
import {
  FakeSandbox,
  apiJson,
  makeDeferred,
  openSse,
  startEngineHttpServer,
  waitFor,
  type RunningTestServer,
  type SseProbe
} from './helpers.js';

const baseConfig = loadConfig();
const LIVE_ENABLED = Boolean(baseConfig.deepseekApiKey) && process.env.RUN_DEEPSEEK_LIVE !== '0';

interface LiveHarness {
  engine: OrchestratorEngine;
  sandbox: FakeSandbox;
  server: RunningTestServer;
  wireViolations: string[];
  httpStatuses: number[];
  childWireBodies: Array<Array<Record<string, unknown>>>;
  close: () => Promise<void>;
}

const liveClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of liveClosers.splice(0).reverse()) {
    try {
      await close();
    } catch {
      /* best-effort */
    }
  }
});

async function makeLiveHarness(opts: {
  dataDir: string;
  maxChildIterations?: number;
  autoMemoryExtraction?: boolean;
  onChildLlmRequest?: (taskId: string, messages: LlmRequest['messages']) => void;
}): Promise<LiveHarness> {
  const config = { ...baseConfig, dataDir: opts.dataDir };
  fs.mkdirSync(config.dataDir, { recursive: true });

  const wireViolations: string[] = [];
  const httpStatuses: number[] = [];
  const childWireBodies: Array<Array<Record<string, unknown>>> = [];

  const instrumentedFetch: typeof fetch = async (input, init) => {
    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as { model?: string; messages?: Array<Record<string, unknown>> };
        const msgs = parsed.messages ?? [];
        const isChildReq = msgs.some((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('你现在处于**执行模式**'));
        if (isChildReq) childWireBodies.push(msgs);
        msgs.forEach((m, idx) => {
          if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            if (!Object.prototype.hasOwnProperty.call(m, 'reasoning_content') || typeof m.reasoning_content !== 'string') {
              wireViolations.push(`missing reasoning_content on wire assistant tool_calls message #${idx} (model=${parsed.model})`);
            }
          }
        });
      } catch (err) {
        if (err instanceof SyntaxError) wireViolations.push('request body was not valid JSON');
      }
    }
    const res = await fetch(input, init);
    httpStatuses.push(res.status);
    return res;
  };

  const realLlm: LlmClient = new DeepSeekClient({
    apiKey: config.deepseekApiKey,
    baseUrl: config.deepseekBaseUrl,
    fetchImpl: instrumentedFetch
  });

  const sandbox = new FakeSandbox();
  const engine = new OrchestratorEngine(
    { config, sandbox },
    {
      llm: realLlm,
      enableCron: false,
      maxChildIterations: opts.maxChildIterations ?? 15,
      autoMemoryExtraction: opts.autoMemoryExtraction ?? false,
      onChildLlmRequest: opts.onChildLlmRequest
    }
  );
  const server = await startEngineHttpServer(engine, sandbox);

  const close = async () => {
    await server.close();
    await engine.shutdown();
    fs.rmSync(opts.dataDir, { recursive: true, force: true });
  };
  liveClosers.push(close);

  return { engine, sandbox, server, wireViolations, httpStatuses, childWireBodies, close };
}

function messagesAfter(all: ChatMessage[], anchorId: string): ChatMessage[] {
  const idx = all.findIndex((m) => m.id === anchorId);
  return idx >= 0 ? all.slice(idx + 1) : all;
}

describe.runIf(LIVE_ENABLED)('LIVE DeepSeek API — dual-model channel, steering, memory & reasoning_content', () => {
  it('1) 主会话 + 旁聊创建与父通道普通对话秒回（并行唤醒沙箱、不派发子任务）', async () => {
    const h = await makeLiveHarness({ dataDir: `/tmp/manus-next-live-${Date.now()}-qa` });
    const base = h.server.baseUrl;

    const sessionsRes = await apiJson<{ sessions: Array<{ id: string; pinned: boolean; kind: string }> }>(base, 'GET', '/api/sessions');
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.data.sessions.some((s) => s.id === 'main' && s.pinned && s.kind === 'main')).toBe(true);

    const sideRes = await apiJson<{ session: { id: string; kind: string; title: string } }>(base, 'POST', '/api/sessions', { title: '日常问答旁聊', kind: 'side' });
    expect(sideRes.status).toBe(200);
    const sideId = sideRes.data.session.id;
    expect(sideId).not.toBe('main');

    // Also verify GET /api/sessions/:id/events delivers streaming parent deltas over real HTTP SSE.
    const probe: SseProbe = openSse(base, `/api/sessions/${sideId}/events`);
    try {
      const t0 = Date.now();
      const post = await apiJson<{ userMessage: ChatMessage; accepted: boolean; activeTaskId: string | null }>(
        base,
        'POST',
        `/api/sessions/${sideId}/messages`,
        { content: '你好！请直接告诉我 3+4 等于几，一句话简短回答即可。' }
      );
      expect(post.status).toBe(200);
      expect(post.data.accepted).toBe(true);

      const msgs = await waitFor(
        async () => {
          const r = await apiJson<{ messages: ChatMessage[] }>(base, 'GET', `/api/sessions/${sideId}`);
          return r.data.messages;
        },
        (m) => m.some((x) => x.role === 'assistant' && x.channel === 'parent_coordinator'),
        { timeoutMs: 45_000, intervalMs: 100, label: 'parent direct reply' }
      );
      const elapsedMs = Date.now() - t0;
      const reply = msgs.find((m) => m.role === 'assistant' && m.channel === 'parent_coordinator')!;
      console.log(`[live-test 1] parent direct reply latency=${elapsedMs}ms, reply=${JSON.stringify(reply.content.slice(0, 80))}`);
      expect(reply.content).toContain('7');
      expect(elapsedMs).toBeLessThan(30_000);

      const detail = (await apiJson<{ tasks: TaskRunRecord[]; session: { runState: string } }>(base, 'GET', `/api/sessions/${sideId}`)).data;
      expect(detail.tasks).toHaveLength(0); // no child dispatched
      expect(detail.session.runState).toBe('idle');
      expect(h.sandbox.execLog).toHaveLength(0); // No tools needed for the reply.
      expect(h.sandbox.ensureReadyCalls).toBe(1);

      // SSE side stream observed the message and finished
      await waitFor(() => probe.events.filter((e) => e.type === 'message.created').length, (n) => n >= 2, { timeoutMs: 3000 });
      expect(h.wireViolations).toEqual([]);
    } finally {
      probe.close();
    }
  }, 60_000);

  it('2) 父通道 save_memory + FTS5/pinned 记忆跨会话检索问答 + 真实 DeepSeek 自动记忆提炼', async () => {
    const h = await makeLiveHarness({ dataDir: `/tmp/manus-next-live-${Date.now()}-mem` });
    const base = h.server.baseUrl;

    await apiJson(base, 'POST', '/api/sessions/main/messages', {
      content: '请记住两件关于我的事：1) 我最喜欢的编程语言是 Rust；2) 我汇报工作时偏好深色主题。请简短确认你已记住。'
    });

    await waitFor(
      async () => {
        await h.engine.waitForIdle(30_000);
        return h.engine.store.listMemories();
      },
      (mems) => mems.some((m) => m.content.includes('Rust')) && mems.some((m) => m.content.includes('深色')),
      { timeoutMs: 60_000, intervalMs: 300, label: 'save_memory via real parent LLM' }
    );

    // Verify FTS5 trigram retrieval on stored real memories
    expect(h.engine.store.searchMemories('Rust').length).toBeGreaterThanOrEqual(1);
    expect(h.engine.store.searchMemories('深色主题').length).toBeGreaterThanOrEqual(1);

    // New side-chat must recall memory from shared store without main-chat history
    const side = (await apiJson<{ session: { id: string } }>(base, 'POST', '/api/sessions', { title: '记忆验证旁聊', kind: 'side' })).data.session;
    await apiJson(base, 'POST', `/api/sessions/${side.id}/messages`, { content: '我最喜欢的编程语言是什么？请直接回答语言名称。' });
    const sideMsgs = await waitFor(
      async () => (await apiJson<{ messages: ChatMessage[] }>(base, 'GET', `/api/sessions/${side.id}`)).data.messages,
      (m) => m.some((x) => x.role === 'assistant' && x.content.trim().length > 0),
      { timeoutMs: 45_000, intervalMs: 100, label: 'cross-session memory recall' }
    );
    const answer = sideMsgs.find((m) => m.role === 'assistant')!;
    console.log(`[live-test 2] cross-session recall answer=${JSON.stringify(answer.content)}`);
    expect(answer.content.toLowerCase()).toContain('rust');
    expect(h.engine.store.listTaskRuns(side.id)).toHaveLength(0);

    // Direct real-LLM memory distillation (jsonMode + parse + dedup + SQLite persistence)
    const distilled = await extractMemories({
      llm: h.engine.llm,
      model: h.engine.config.parentModel,
      store: h.engine.store,
      sessionId: side.id,
      transcript: {
        userMessages: ['以后帮我写技术文档的时候，一律用简体中文，标题层级不要超过三级。'],
        goal: '撰写部署手册',
        steers: [],
        summary: '已完成中文部署手册'
      }
    });
    console.log(`[live-test 2] distilled memories=${JSON.stringify(distilled.map((d) => d.content))}`);
    expect(distilled.length).toBeGreaterThanOrEqual(1);
    expect(distilled.some((m) => m.content.includes('简体中文') || m.content.includes('中文'))).toBe(true);
    expect(h.wireViolations).toEqual([]);
    expect(h.httpStatuses.includes(400)).toBe(false);
  }, 120_000);

  it('3) 父派发子任务 -> 真实 deepseek-flash 多轮 tool_calls + reasoning_content 零 400 -> 沙箱执行与产物注册闭环', async () => {
    const h = await makeLiveHarness({ dataDir: `/tmp/manus-next-live-${Date.now()}-child`, maxChildIterations: 20, autoMemoryExtraction: false });
    const base = h.server.baseUrl;

    await apiJson(base, 'POST', '/api/sessions/main/messages', {
      content:
        '请在共享电脑上帮我完成一个小任务：\n' +
        '1. 用 sandbox_write_file 创建文件 /home/user/workspace/hello-manus/index.html，内容是一个包含标题 “Manus Next” 的简单 HTML 页面；\n' +
        '2. 用 sandbox_bash 验证该文件确实存在（例如 ls 或 test -f）；\n' +
        '3. 调用 register_artifact 把这个 index.html 注册为交付产物（标题“欢迎页面”）。\n' +
        '请先用 update_plan 制定简短计划，完成后给出简洁的交付总结。'
    });

    const completedTask = await waitFor(
      async () => {
        const detail = await apiJson<{ tasks: TaskRunRecord[] }>(base, 'GET', '/api/sessions/main');
        return detail.data.tasks;
      },
      (tasks) => tasks.some((t) => t.status === 'completed' || t.status === 'failed'),
      { timeoutMs: 150_000, intervalMs: 500, label: 'child task finished' }
    );

    const task = completedTask.find((t) => t.status === 'completed') ?? completedTask[0];
    console.log(
      `[live-test 3] task status=${task.status}, actions=${task.actions.length}, tools=${task.actions.map((a) => a.toolName).join(',')}, childWireTurns=${h.childWireBodies.length}`
    );
    expect(task.status, `child failed with error=${task.error}`).toBe('completed');
    expect(task.actions.length).toBeGreaterThanOrEqual(3);
    expect(task.planSteps.length).toBeGreaterThanOrEqual(1);
    expect(task.actions.some((a) => a.toolName === 'sandbox_write_file' || a.toolName === 'sandbox_bash')).toBe(true);
    expect(task.actions.some((a) => a.toolName === 'register_artifact')).toBe(true);

    const artifacts = h.engine.store.listArtifacts({ sessionId: 'main' });
    expect(artifacts.length).toBeGreaterThanOrEqual(1);
    expect(artifacts.some((a) => a.sandboxPath.endsWith('index.html'))).toBe(true);
    expect(artifacts[0].previewUrl).toContain('/api/sandbox/files/content?path=');
    expect(artifacts[0].previewUrl).toContain('raw=1');

    // child_executor structured delivery message
    const msgs = h.engine.store.listMessages('main');
    expect(msgs.some((m) => m.channel === 'child_executor' && m.taskRunId === task.id)).toBe(true);
    expect(h.engine.store.getSession('main')?.runState).toBe('idle');

    // Iron rule verified on ACTUAL HTTP request bodies sent to DeepSeek API:
    expect(h.childWireBodies.length).toBeGreaterThanOrEqual(3); // multi-turn tool_calls loop
    expect(h.wireViolations).toEqual([]);
    expect(h.httpStatuses.includes(400)).toBe(false);
    expect(h.httpStatuses.every((s) => s === 200)).toBe(true);
    for (const body of h.childWireBodies) {
      expect(body[0]).toBeDefined();
      for (const m of body) {
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && (m.tool_calls as unknown[]).length > 0) {
          expect(typeof m.reasoning_content).toBe('string');
        }
      }
    }
  }, 180_000);

  it('4) 子任务运行中途用户插话：顺便提问不中断后台任务 vs steer 实时改需求被真实采纳', async () => {
    const buildStarted = makeDeferred();
    const buildGate = makeDeferred();
    const h = await makeLiveHarness({
      dataDir: `/tmp/manus-next-live-${Date.now()}-steer`,
      maxChildIterations: 18,
      autoMemoryExtraction: false
    });
    const base = h.server.baseUrl;

    h.sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('simulate-slow-build-step')) {
        buildStarted.resolve();
        // Block until test releases gate (safety 90s timeout to avoid leaks on failure).
        let safetyTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            buildGate.promise,
            new Promise((r) => {
              safetyTimer = setTimeout(r, 90_000);
              safetyTimer.unref?.();
            })
          ]);
        } finally {
          if (safetyTimer) clearTimeout(safetyTimer);
        }
        return { exitCode: 0, stdout: 'slow build step finished\n', stderr: '' };
      }
      return undefined;
    };

    await apiJson(base, 'POST', '/api/sessions/main/messages', {
      content:
        '请严格按顺序完成这个任务（先做第一步，不要提前写第二步的文件）：\n' +
        '1. 先调用 sandbox_bash 执行命令 `simulate-slow-build-step`（这是一个模拟的慢速构建步骤，必须等它执行返回后再进行下一步）。\n' +
        '2. 构建返回后，用 sandbox_write_file 创建文件 `/home/user/workspace/live-steer.txt`，内容写 `initial build done`。\n' +
        '3. 调用 register_artifact 注册你写入的这个文件，然后输出交付总结。'
    });

    try {
    await Promise.race([
      buildStarted.promise,
      new Promise((_, rej) => {
        const t = setTimeout(() => rej(new Error('child never entered simulate-slow-build-step within 90s')), 90_000);
        t.unref?.();
      })
    ]);

    const originalTask = h.engine.getActiveTask('main');
    expect(originalTask, 'child task must be running').not.toBeNull();
    expect(originalTask!.status).toBe('running');
    expect(h.engine.store.getSession('main')?.runState).toBe('executing');
    const originalId = originalTask!.id;

    // ---- Interruption A: side question ("顺便提问") — must NOT interrupt child
    const postA = await apiJson<{ userMessage: ChatMessage; accepted: boolean; activeTaskId: string | null }>(
      base,
      'POST',
      '/api/sessions/main/messages',
      { content: '顺便问个小问题：水的化学式是什么？请用一句话直接回答我，不要修改任何文件或任务。' }
    );
    expect(postA.status).toBe(200);
    expect(postA.data.accepted).toBe(true);
    expect(postA.data.activeTaskId).toBe(originalId);

    const afterA = await waitFor(
      () => Promise.resolve(messagesAfter(h.engine.store.listMessages('main'), postA.data.userMessage.id)),
      (list) => list.some((m) => m.role === 'assistant' && m.channel === 'parent_coordinator'),
      { timeoutMs: 45_000, intervalMs: 100, label: 'interruption A ack' }
    );
    const ackA = afterA.find((m) => m.role === 'assistant' && m.channel === 'parent_coordinator')!;
    console.log(`[live-test 4] interruption A (side question) reply: ${JSON.stringify(ackA.content)} (isInterruptionAck=${ackA.isInterruptionAck})`);
    expect(ackA.isInterruptionAck).toBe(true);
    expect(ackA.content.replace(/₂/g, '2')).toContain('H2O');

    // Child is STILL running untouched, same task id, steerQueue untouched by side question
    expect(h.engine.getActiveTask('main')?.id).toBe(originalId);
    expect(h.engine.getActiveTask('main')?.status).toBe('running');
    expect(h.engine.getActiveRun('main')?.controller.signal.aborted).toBe(false);
    expect(h.engine.store.getTaskRun(originalId)?.steerHistory ?? []).toHaveLength(0);

    // ---- Interruption B: steer ("修改需求") — must inject/steer and change deliverable
    const postB = await apiJson<{ userMessage: ChatMessage }>(
      base,
      'POST',
      '/api/sessions/main/messages',
      {
        content:
          '等等，我修改一下刚才任务的要求：第二步的文件名不要叫 live-steer.txt 了，改成 `/home/user/workspace/steered-final.md`，而且文件内容必须写上「实时插话已生效」这几个字。'
      }
    );
    expect(postB.status).toBe(200);

    const afterB = await waitFor(
      () => Promise.resolve(messagesAfter(h.engine.store.listMessages('main'), postB.data.userMessage.id)),
      (list) => list.some((m) => m.role === 'assistant' && m.isInterruptionAck),
      { timeoutMs: 45_000, intervalMs: 100, label: 'interruption B ack' }
    );
    const ackB = afterB.find((m) => m.isInterruptionAck)!;
    console.log(`[live-test 4] interruption B (steer) ack: ${JSON.stringify(ackB.content)}`);

    // Confirm directive reached child steer pipeline (steerHistory on active task)
    const steerTask = await waitFor(
      () => Promise.resolve(h.engine.getActiveTask('main')),
      (t) => Boolean(t && t.steerHistory.some((s) => s.includes('steered-final'))),
      { timeoutMs: 15_000, intervalMs: 100, label: 'directive in task steerHistory' }
    );
    expect(steerTask).not.toBeNull();

    // Record child request count before releasing slow build so we can assert post-steer LLM turns saw the directive.
    const wireCountBeforeRelease = h.childWireBodies.length;
    buildGate.resolve();

    expect(await h.engine.waitForIdle(150_000)).toBe(true);

    const allTasks = h.engine.store.listTaskRuns('main');
    console.log(`[live-test 4] final tasks=${allTasks.map((t) => `${t.id.slice(0, 12)}:${t.status}`).join(', ')}`);
    const completedAfterSteer = allTasks.filter((t) => t.status === 'completed');
    expect(completedAfterSteer.length).toBeGreaterThanOrEqual(1);

    // Verify the live steer actually reached a subsequent child LLM request after slow build returned
    const postReleaseBodies = h.childWireBodies.slice(wireCountBeforeRelease);
    expect(postReleaseBodies.length).toBeGreaterThanOrEqual(1);
    const sawSteerInLiveContext = postReleaseBodies.some((msgs) =>
      msgs.some((m) => typeof m.content === 'string' && m.content.includes('steered-final.md') && m.content.includes('实时插话'))
    );
    expect(sawSteerInLiveContext, 'steer directive must be injected into child LLM context on next turn').toBe(true);

    // End-to-end deliverable reflects user's mid-run change (filename AND content)!
    const steeredContent = h.sandbox.files.get('/home/user/workspace/steered-final.md');
    console.log(`[live-test 4] steered-final.md content=${JSON.stringify(steeredContent)}`);
    expect(steeredContent, 'child should write steered-final.md instead of original filename').toBeDefined();
    expect(steeredContent).toContain('实时插话已生效');

    // Session runState converged to idle (not stuck in executing/steering)
    expect(h.engine.store.getSession('main')?.runState).toBe('idle');
    expect(h.wireViolations).toEqual([]);
    expect(h.httpStatuses.includes(400)).toBe(false);
    } finally {
      buildGate.resolve();
    }
  }, 240_000);
});
