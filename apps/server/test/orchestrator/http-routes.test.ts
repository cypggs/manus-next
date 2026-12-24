import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_MANUS_SKILLS, type ArtifactRecord, type AutomationRecord, type ChatMessage, type GoalRecord, type MemoryRecord, type SessionSummary, type TaskRunRecord } from '@manus-next/shared';
import { createOrchestratorService, OrchestratorEngine } from '../../src/orchestrator/index.js';
import { parseSkillScan, SANDBOX_SKILLS_DIR } from '../../src/orchestrator/skills.js';
import {
  FakeSandbox,
  ScriptedLlm,
  apiJson,
  createEngine,
  makeTestConfig,
  openSse,
  startEngineHttpServer,
  textResult,
  toolResult,
  waitFor,
  type RunningTestServer,
  type SseProbe
} from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
});

async function setupHttp(llm = new ScriptedLlm([], textResult('父通道默认回复'))): Promise<{
  engine: OrchestratorEngine;
  sandbox: FakeSandbox;
  server: RunningTestServer;
}> {
  const sandbox = new FakeSandbox();
  const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false, heartbeatMs: 60 });
  cleanups.push(() => engine.shutdown());
  const server = await startEngineHttpServer(engine, sandbox);
  cleanups.push(() => server.close());
  return { engine, sandbox, server };
}

describe('REST API + SSE HTTP integration (frozen protocol.ts & frontend api.ts)', () => {
  it('createOrchestratorService factory satisfies OrchestratorService contract and serves /api/sessions + SSE', async () => {
    const sandbox = new FakeSandbox();
    const config = makeTestConfig();
    cleanups.push(() => fs.promises.rm(config.dataDir, { recursive: true, force: true }).then(() => {}));
    const service = createOrchestratorService({ config, sandbox }, { enableCron: false, llm: new ScriptedLlm([], textResult('hi')) });
    cleanups.push(() => service.shutdown());
    expect(typeof service.registerRoutes).toBe('function');
    expect(typeof service.broadcastEvent).toBe('function');
    expect(typeof service.shutdown).toBe('function');

    const express = (await import('express')).default;
    const app = express();
    service.registerRoutes(app);
    const http = await import('node:http');
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const addr = srv.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const res = await apiJson<{ sessions: SessionSummary[] }>(base, 'GET', '/api/sessions');
    expect(res.status).toBe(200);
    expect(res.data.sessions[0].id).toBe('main');
  });

  it('covers complete sessions CRUD, messaging, attachments, stop, clear, and validation errors', async () => {
    const llm = new ScriptedLlm(
      [toolResult([{ name: 'dispatch_child_task', args: { goal: '写文件 output/hello.txt 并注册产物', ack: '收到，我马上开始写文件。' } }])],
      textResult('任务完成')
    );
    // Child tool loop uses same ScriptedLlm queue — append child steps.
    llm.push(toolResult([{ name: 'sandbox_write_file', args: { path: 'output/hello.txt', content: 'hello world' } }]));
    llm.push(toolResult([{ name: 'register_artifact', args: { path: 'output/hello.txt', title: '问候文件' } }]));
    llm.push(textResult('已经写好 hello.txt 并注册为产物。'));
    const { engine, server } = await setupHttp(llm);
    const base = server.baseUrl;

    // Initial list
    const list1 = await apiJson<{ sessions: SessionSummary[] }>(base, 'GET', '/api/sessions');
    expect(list1.status).toBe(200);
    expect(list1.data.sessions[0]).toMatchObject({ id: 'main', kind: 'main', pinned: true });

    // Create side session
    const created = await apiJson<{ session: SessionSummary }>(base, 'POST', '/api/sessions', { title: '项目 Alpha 旁聊', kind: 'side' });
    expect(created.status).toBe(200);
    const sid = created.data.session.id;
    expect(sid).not.toBe('main');

    // Rename
    const renamed = await apiJson<{ session: SessionSummary }>(base, 'PATCH', `/api/sessions/${sid}`, { title: '改名后的旁聊' });
    expect(renamed.data.session.title).toBe('改名后的旁聊');

    // Bad rename -> 400
    expect((await apiJson(base, 'PATCH', `/api/sessions/${sid}`, { title: '   ' })).status).toBe(400);
    expect((await apiJson(base, 'GET', '/api/sessions/nonexistent')).status).toBe(404);
    expect((await apiJson(base, 'POST', '/api/sessions/nonexistent/messages', { content: 'hi' })).status).toBe(404);
    expect((await apiJson(base, 'POST', `/api/sessions/${sid}/messages`, { content: '' })).status).toBe(400);

    // Send message with attachments and proMode
    const msgRes = await apiJson<{ userMessage: ChatMessage; accepted: boolean; activeTaskId: string | null }>(
      base,
      'POST',
      `/api/sessions/${sid}/messages`,
      { content: '帮我创建 hello 文件', proMode: true, attachmentPaths: ['briefs/spec.md'] }
    );
    expect(msgRes.status).toBe(200);
    expect(msgRes.data.accepted).toBe(true);
    expect(msgRes.data.userMessage.attachments?.[0].name).toBe('spec.md');
    expect(msgRes.data.userMessage.attachments?.[0].downloadUrl).toContain('/api/sandbox/files/content?path=');

    // Poll session detail until child completes and artifacts land
    const detail = await waitFor(
      () => apiJson<{ session: SessionSummary; messages: ChatMessage[]; tasks: TaskRunRecord[]; artifacts: ArtifactRecord[] }>(base, 'GET', `/api/sessions/${sid}`),
      (r) => r.status === 200 && r.data.tasks.length === 1 && r.data.tasks[0].status === 'completed' && r.data.artifacts.length === 1,
      { timeoutMs: 10_000, intervalMs: 80 }
    );
    expect(detail.data.session.runState).toBe('idle');
    expect(detail.data.artifacts[0].sandboxPath).toBe('/home/user/workspace/output/hello.txt');
    expect(detail.data.artifacts[0].previewUrl).toContain('/api/sandbox/files/content?path=');
    expect(detail.data.artifacts[0].previewUrl).toContain('raw=1');
    expect(detail.data.messages.some((m) => m.channel === 'child_executor')).toBe(true);

    // Global and filtered artifacts
    const allArt = await apiJson<{ artifacts: ArtifactRecord[] }>(base, 'GET', '/api/artifacts');
    expect(allArt.data.artifacts.length).toBeGreaterThanOrEqual(1);
    const filteredArt = await apiJson<{ artifacts: ArtifactRecord[] }>(base, 'GET', `/api/artifacts?sessionId=${sid}`);
    expect(filteredArt.data.artifacts).toHaveLength(1);
    const mainArt = await apiJson<{ artifacts: ArtifactRecord[] }>(base, 'GET', '/api/artifacts?sessionId=main');
    expect(mainArt.data.artifacts).toHaveLength(0);

    // Stop endpoint always converges to idle
    const stop = await apiJson<{ ok: boolean }>(base, 'POST', `/api/sessions/${sid}/stop`);
    expect(stop.status).toBe(200);
    expect(stop.data.ok).toBe(true);

    // Main session cannot be deleted without clear=1
    expect((await apiJson(base, 'DELETE', '/api/sessions/main')).status).toBe(400);
    const cleared = await apiJson<{ ok: boolean }>(base, 'DELETE', '/api/sessions/main?clear=1');
    expect(cleared.status).toBe(200);
    expect(cleared.data.ok).toBe(true);

    // Delete side session
    expect((await apiJson(base, 'DELETE', `/api/sessions/${sid}`)).status).toBe(200);
    expect((await apiJson(base, 'GET', `/api/sessions/${sid}`)).status).toBe(404);
    void engine;
  });

  it('covers memories (incl PATCH pin), goals, automations, skills merging, and malformed JSON handling', async () => {
    const { sandbox, server } = await setupHttp();
    const base = server.baseUrl;

    // Memories CRUD + FTS q search
    const m1 = await apiJson<{ memory: MemoryRecord }>(base, 'POST', '/api/memories', { category: 'preference', content: '用户喜欢抹茶拿铁咖啡', pinned: false });
    expect(m1.status).toBe(200);
    const mid = m1.data.memory.id;
    const pin = await apiJson<{ memory: MemoryRecord }>(base, 'PATCH', `/api/memories/${mid}`, { pinned: true });
    expect(pin.status).toBe(200);
    expect(pin.data.memory.pinned).toBe(true);

    const search = await apiJson<{ memories: MemoryRecord[] }>(base, 'GET', `/api/memories?q=${encodeURIComponent('抹茶拿铁')}`);
    expect(search.data.memories.some((m) => m.id === mid)).toBe(true);
    expect((await apiJson(base, 'POST', '/api/memories', { category: 'nope', content: 'bad' })).status).toBe(400);
    expect((await apiJson(base, 'PATCH', '/api/memories/missing', { pinned: true })).status).toBe(404);
    expect((await apiJson(base, 'DELETE', `/api/memories/${mid}`)).data).toEqual({ ok: true });

    // Goals CRUD
    const g = await apiJson<{ goal: GoalRecord }>(base, 'POST', '/api/goals', { title: '学会 Rust', description: '完成小项目' });
    expect(g.status).toBe(200);
    const gid = g.data.goal.id;
    const gp = await apiJson<{ goal: GoalRecord }>(base, 'PATCH', `/api/goals/${gid}`, { note: '读完第一章', status: 'active' });
    expect(gp.data.goal.progressNotes).toHaveLength(1);
    expect((await apiJson(base, 'PATCH', `/api/goals/${gid}`, { status: 'invalid' })).status).toBe(400);
    expect((await apiJson(base, 'PATCH', `/api/goals/${gid}`, { status: 'completed' })).data.goal.status).toBe('completed');
    expect((await apiJson<{ goals: GoalRecord[] }>(base, 'GET', '/api/goals')).data.goals).toHaveLength(1);
    expect((await apiJson(base, 'DELETE', `/api/goals/${gid}`)).status).toBe(200);

    // Automations CRUD + manual run endpoint
    expect((await apiJson(base, 'POST', '/api/automations', { name: 'bad', cronExpression: 'bad cron', prompt: 'x' })).status).toBe(400);
    const a = await apiJson<{ automation: AutomationRecord }>(base, 'POST', '/api/automations', {
      name: '周报',
      cronExpression: '0 18 * * 5',
      prompt: '整理本周进展',
      targetSessionId: 'main'
    });
    expect(a.status).toBe(200);
    const aid = a.data.automation.id;
    expect((await apiJson<{ automation: AutomationRecord }>(base, 'PATCH', `/api/automations/${aid}`, { enabled: false })).data.automation.enabled).toBe(false);
    expect((await apiJson(base, 'PATCH', `/api/automations/${aid}`, { cronExpression: 'nope' })).status).toBe(400);
    expect((await apiJson(base, 'PATCH', `/api/automations/missing`, { enabled: true })).status).toBe(404);
    const run = await apiJson<{ ok: boolean; taskId: string | null }>(base, 'POST', `/api/automations/${aid}/run`);
    expect(run.status).toBe(200);
    expect(run.data.ok).toBe(true);
    expect(run.data.taskId).toBeTruthy();
    expect((await apiJson<{ automations: AutomationRecord[] }>(base, 'GET', '/api/automations')).data.automations).toHaveLength(1);
    expect((await apiJson(base, 'DELETE', `/api/automations/${aid}`)).status).toBe(200);
    expect((await apiJson<{ automations: AutomationRecord[] }>(base, 'GET', '/api/automations')).data.automations).toHaveLength(0);

    // Skills: when sandbox uninitialized -> pure 54 catalog; when ready -> merges live scan
    sandbox.infoStatus = 'uninitialized';
    const skillsCold = await apiJson<{ skills: Array<{ slug: string }> }>(base, 'GET', '/api/skills');
    expect(skillsCold.data.skills.length).toBe(DEFAULT_MANUS_SKILLS.length);
    expect(DEFAULT_MANUS_SKILLS.length).toBe(54);

    sandbox.infoStatus = 'ready';
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes(SANDBOX_SKILLS_DIR)) {
        return {
          exitCode: 0,
          stderr: '',
          stdout: `@@MANUS_NEXT_SKILL@@brand-new-skill\n---\nname: Brand New Skill\ndescription: Live sandbox custom skill\n---\nBody\n`
        };
      }
      return undefined;
    };
    const skillsLive = await apiJson<{ skills: Array<{ slug: string; name: string }> }>(base, 'GET', '/api/skills');
    expect(skillsLive.data.skills.length).toBe(DEFAULT_MANUS_SKILLS.length + 1);
    expect(skillsLive.data.skills.some((s) => s.slug === 'brand-new-skill' && s.name === 'Brand New Skill')).toBe(true);
    expect(parseSkillScan('')).toEqual([]);

    // Malformed JSON -> clean 400 JSON (never crashes Node)
    const badJson = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{broken json' });
    expect(badJson.status).toBe(400);
    expect(typeof (await badJson.json()).error).toBe('string');
  });

  it('streams RealtimeEvent over SSE (/api/events and /api/sessions/:id/events) with heartbeat and session filtering', async () => {
    const { engine, server } = await setupHttp();
    const base = server.baseUrl;
    const side = engine.createSideSession('SSE 过滤测试');

    const globalProbe: SseProbe = openSse(base, '/api/events');
    const sideProbe: SseProbe = openSse(base, `/api/sessions/${encodeURIComponent(side.id)}/events`);
    cleanups.push(async () => {
      globalProbe.close();
      sideProbe.close();
    });

    // 404 for unknown session SSE
    const notFound = await fetch(`${base}/api/sessions/does-not-exist/events`);
    expect(notFound.status).toBe(404);
    await notFound.body?.cancel();

    await waitFor(() => globalProbe.events.length, (n) => n >= 1, { timeoutMs: 3000 });
    expect(globalProbe.events[0].type).toBe('connected');
    await waitFor(() => globalProbe.comments.length, (n) => n >= 1, { timeoutMs: 2000 });
    expect(globalProbe.comments.some((c) => c.includes('ping'))).toBe(true);

    // Trigger events via real API + broadcast
    engine.postUserMessage('main', { content: '你好 SSE' });
    engine.postUserMessage(side.id, { content: '旁聊专属消息' });
    engine.saveMemory({ category: 'fact', content: 'SSE 测试记忆' });

    await waitFor(
      () => globalProbe.events.filter((e) => e.type === 'message.created').length,
      (n) => n >= 3,
      { timeoutMs: 5000 }
    );
    // Side probe should receive side message.created and global memory.updated, but NOT main's message.created.
    await waitFor(
      () => sideProbe.events.filter((e) => e.type === 'message.created' && e.message.sessionId === side.id).length,
      (n) => n >= 1,
      { timeoutMs: 3000 }
    );
    const sideCreatedMsgs = sideProbe.events.filter((e) => e.type === 'message.created');
    expect(sideCreatedMsgs.every((e) => e.type === 'message.created' && e.message.sessionId === side.id)).toBe(true);
    expect(sideProbe.events.some((e) => e.type === 'memory.updated')).toBe(true);
  });

  it('persists sessions, messages, tasks, artifacts, memories, goals, automations across restart and recovers interrupted runs', async () => {
    const config = makeTestConfig();
    cleanups.push(() => fs.promises.rm(config.dataDir, { recursive: true, force: true }).then(() => {}));
    const dbPath = path.join(config.dataDir, 'persist-check.db');
    const sandbox = new FakeSandbox();

    const e1 = new OrchestratorEngine({ config, sandbox }, { llm: new ScriptedLlm([], textResult('ok')), enableCron: false, autoMemoryExtraction: false, dbPath });
    const side = e1.createSideSession('重启前的旁聊');
    e1.store.createMessage({ sessionId: side.id, role: 'user', channel: 'user', content: '重启前的历史消息' });
    e1.saveMemory({ category: 'project', content: '持久化项目代号 Phoenix', pinned: true });
    e1.createGoal({ title: '持久化目标' });
    e1.createAutomation({ name: '持久化定时', cronExpression: '0 10 * * *', prompt: '测试' });

    // Simulate unclean shutdown with an in-flight row on disk (not tracked in engine1.active).
    const now = new Date().toISOString();
    e1.store.createTaskRun({
      id: 'task_inflight_disk',
      sessionId: 'main',
      goal: '中断在磁盘上的任务',
      status: 'running',
      planSteps: [{ id: 's1', index: 0, title: '步骤1', status: 'in_progress' }],
      actions: [],
      steerHistory: [],
      startedAt: now,
      completedAt: null
    });
    e1.store.updateSession('main', { runState: 'executing', activeTaskTitle: '中断在磁盘上的任务' });
    await e1.shutdown();

    const e2 = new OrchestratorEngine({ config, sandbox }, { llm: new ScriptedLlm([], textResult('ok')), enableCron: false, autoMemoryExtraction: false, dbPath });
    cleanups.push(() => e2.shutdown());

    expect(e2.store.listSessions().some((s) => s.id === side.id)).toBe(true);
    expect(e2.store.listMessages(side.id)[0].content).toBe('重启前的历史消息');
    expect(e2.store.searchMemories('Phoenix')[0].content).toContain('Phoenix');
    expect(e2.store.listGoals()[0].title).toBe('持久化目标');
    expect(e2.store.listAutomations()[0].name).toBe('持久化定时');
    expect(e2.store.getTaskRun('task_inflight_disk')?.status).toBe('cancelled');
    expect(e2.store.getSession('main')?.runState).toBe('idle');
    expect(e2.store.getSession('main')?.activeTaskTitle).toBeNull();
  });
});
