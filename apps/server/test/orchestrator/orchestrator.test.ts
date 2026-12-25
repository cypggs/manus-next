import { afterEach, describe, expect, it } from 'vitest';
import type { RealtimeEvent } from '@manus-next/shared';
import { toWireMessages, type LlmClient, type LlmRequest, type LlmResult } from '../../src/orchestrator/llm.js';
import type { OrchestratorEngine } from '../../src/orchestrator/engine.js';
import {
  FakeSandbox,
  ScriptedLlm,
  collectEvents,
  createEngine,
  makeDeferred,
  textResult,
  toolResult,
  waitFor
} from './helpers.js';

const engines: OrchestratorEngine[] = [];

function trackEngine<T extends OrchestratorEngine>(e: T): T {
  engines.push(e);
  return e;
}

function isChildRequest(req: LlmRequest): boolean {
  return Boolean(req.tools?.some((t) => t.function.name === 'sandbox_bash'));
}

/** Build an interleaving-safe LLM client that separates child turns from parent turns. */
function routerLlm(handlers: {
  child?: (req: LlmRequest, turn: number) => Promise<LlmResult> | LlmResult;
  parent?: (req: LlmRequest, turn: number) => Promise<LlmResult> | LlmResult;
  memory?: (req: LlmRequest) => Promise<LlmResult> | LlmResult;
}): LlmClient & { childRequests: LlmRequest[]; parentRequests: LlmRequest[] } {
  let childTurn = 0;
  let parentTurn = 0;
  const childRequests: LlmRequest[] = [];
  const parentRequests: LlmRequest[] = [];
  return {
    childRequests,
    parentRequests,
    async complete(req) {
      const snap = JSON.parse(JSON.stringify(req)) as LlmRequest;
      if (req.jsonMode || !req.tools?.length) {
        return handlers.memory ? handlers.memory(req) : textResult('{"memories":[]}');
      }
      if (isChildRequest(req)) {
        childTurn += 1;
        childRequests.push(snap);
        return handlers.child ? handlers.child(req, childTurn) : textResult('默认子任务完成');
      }
      parentTurn += 1;
      parentRequests.push(snap);
      return handlers.parent ? handlers.parent(req, parentTurn) : textResult('默认父回复');
    }
  };
}

afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.shutdown().catch(() => {})));
});

describe('Invisible Parent + Child dual-model engine (scripted LLM unit tests)', () => {
  it('starts waking on every main and side message without blocking a direct reply', async () => {
    const sandbox = new FakeSandbox();
    sandbox.infoStatus = 'paused';
    const wake = makeDeferred();
    sandbox.ensureReady = async () => {
      sandbox.ensureReadyCalls++;
      await wake.promise;
      return sandbox.getInfo();
    };
    const { engine } = createEngine(sandbox, routerLlm({}), {}, { autoMemoryExtraction: false });
    trackEngine(engine);
    const side = engine.createSideSession('test');
    for (const id of ['main', side.id, 'main']) {
      const before = sandbox.ensureReadyCalls;
      engine.postUserMessage(id, { content: '你好' });
      expect(sandbox.ensureReadyCalls).toBe(before + 1);
      expect(await engine.waitForIdle(1000)).toBe(true);
      expect(engine.store.listMessages(id).at(-1)?.content).toBe('默认父回复');
      expect(engine.store.listTaskRuns(id)).toHaveLength(0);
    }
    wake.resolve();
  });

  it('executes full Child Plan-Act-Verify loop with all sandbox tools, screenshots, artifacts, summary and memory extraction', async () => {
    const sandbox = new FakeSandbox();
    const llm = routerLlm({
      parent: () =>
        toolResult([{ name: 'dispatch_child_task', args: { goal: '制作一个 HTML 报告并验证后交付', ack: '好的，我现在就去电脑上帮你做，稍等～', useProModel: false } }]),
      child: (_req, turn) => {
        switch (turn) {
          case 1:
            return toolResult(
              [{ name: 'update_plan', args: { steps: [
                { title: '编写 HTML 报告', status: 'in_progress' },
                { title: '执行命令验证文件', status: 'pending' },
                { title: '注册交付产物', status: 'pending' }
              ] } }],
              '',
              'plan reasoning 1'
            );
          case 2:
            return toolResult([
              { name: 'sandbox_write_file', args: { path: 'report/index.html', content: '<html><body><h1>Hello</h1></body></html>' } },
              { name: 'update_plan', args: { steps: [
                { title: '编写 HTML 报告', status: 'completed' },
                { title: '执行命令验证文件', status: 'in_progress' },
                { title: '注册交付产物', status: 'pending' }
              ] } }
            ], '', 'plan reasoning 2');
          case 3:
            return toolResult([
              { name: 'sandbox_edit_file', args: { path: 'report/index.html', old_str: 'Hello', new_str: 'Manus Next' } },
              { name: 'sandbox_bash', args: { command: 'cat report/index.html' } },
              { name: 'sandbox_list_files', args: { path: '/home/user/workspace/report' } }
            ], '', 'plan reasoning 3');
          case 4:
            return toolResult([
              { name: 'sandbox_browser', args: { action: 'navigate', url: 'http://localhost:8080/index.html' } },
              { name: 'sandbox_desktop', args: { action: 'screenshot' } }
            ], '', 'plan reasoning 4');
          case 5:
            return toolResult([
              { name: 'register_artifact', args: { path: 'report/index.html', title: '演示报告', kind: 'html' } },
              { name: 'update_plan', args: { steps: [
                { title: '编写 HTML 报告', status: 'completed' },
                { title: '执行命令验证文件', status: 'completed' },
                { title: '注册交付产物', status: 'completed' }
              ] } }
            ], '', 'plan reasoning 5');
          default:
            return textResult('### ✅ 完成情况\n已完成报告并通过浏览器验证。\n\n产物：`/home/user/workspace/report/index.html`', 'final reasoning');
        }
      },
      memory: () => textResult('{"memories":[{"category":"preference","content":"用户在做报告时偏好先验证再交付"}]}')
    });

    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: true, maxChildIterations: 25 });
    trackEngine(engine);
    const events = collectEvents(engine);

    const res = engine.postUserMessage('main', { content: '帮我生成一份 HTML 报告' });
    expect(res.accepted).toBe(true);
    expect(res.userMessage.channel).toBe('user');
    expect(res.activeTaskId).toBeNull();

    expect(await engine.waitForIdle(15_000)).toBe(true);

    const tasks = engine.store.listTaskRuns('main');
    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    expect(task.status).toBe('completed');
    expect(task.planSteps).toHaveLength(3);
    expect(task.planSteps.every((s) => s.status === 'completed')).toBe(true);
    expect(task.finalSummary).toContain('已完成报告');

    const toolNames = task.actions.map((a) => a.toolName);
    for (const expected of ['update_plan', 'sandbox_write_file', 'sandbox_edit_file', 'sandbox_bash', 'sandbox_list_files', 'sandbox_browser', 'sandbox_desktop', 'register_artifact']) {
      expect(toolNames).toContain(expected);
    }
    expect(task.actions.every((a) => a.status === 'completed' && Boolean(a.completedAt))).toBe(true);

    const browserAction = task.actions.find((a) => a.toolName === 'sandbox_browser')!;
    expect(browserAction.category).toBe('browser');
    expect(browserAction.screenshotUrl).toBe('/api/sandbox/screenshots/browser-frame.png');
    const desktopAction = task.actions.find((a) => a.toolName === 'sandbox_desktop')!;
    expect(desktopAction.category).toBe('desktop');
    expect(desktopAction.screenshotUrl).toBe('/api/sandbox/screenshots/desktop-frame.png');

    expect(sandbox.files.get('/home/user/workspace/report/index.html')).toContain('Manus Next');

    const artifacts = engine.store.listArtifacts({ sessionId: 'main' });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].kind).toBe('html');
    expect(artifacts[0].previewUrl).toBe(`/api/sandbox/files/content?path=${encodeURIComponent('/home/user/workspace/report/index.html')}&raw=1`);
    expect(events.some((e) => e.type === 'artifact.created')).toBe(true);

    const msgs = engine.store.listMessages('main');
    expect(msgs.some((m) => m.channel === 'parent_coordinator' && m.content.includes('我现在就去'))).toBe(true);
    const summaryMsg = msgs.find((m) => m.channel === 'child_executor');
    expect(summaryMsg?.taskRunId).toBe(task.id);
    expect(summaryMsg?.content).toContain('已完成报告');

    const memories = engine.store.listMemories();
    expect(memories.some((m) => m.content.includes('先验证再交付'))).toBe(true);
    expect(events.some((e) => e.type === 'memory.updated')).toBe(true);
    expect(events.some((e) => e.type === 'task.updated')).toBe(true);
    expect(events.some((e) => e.type === 'action.updated')).toBe(true);
    expect(engine.store.getSession('main')?.runState).toBe('idle');

    expect(llm.childRequests.length).toBeGreaterThanOrEqual(6);
    for (const req of llm.childRequests) {
      for (const m of req.messages) {
        if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
          expect(typeof m.reasoning_content).toBe('string');
          expect('reasoning_content' in toWireMessages([m])[0]).toBe(true);
        }
      }
    }
    const turn3AssistantTools = llm.childRequests[2].messages.filter((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect(turn3AssistantTools.map((m) => m.reasoning_content)).toEqual(expect.arrayContaining(['plan reasoning 1', 'plan reasoning 2']));
  });

  it('routes proModel when useProModel or proMode is requested', async () => {
    const sandbox = new FakeSandbox();
    const llm = routerLlm({
      parent: (_req, turn) =>
        toolResult([{ name: 'dispatch_child_task', args: { goal: `复杂任务${turn}`, ack: '开工', useProModel: turn === 2 } }]),
      child: () => textResult('pro child done')
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.dispatchChildTask('main', { goal: '复杂架构任务', useProModel: true });
    await engine.waitForIdle(10_000);
    expect(llm.childRequests[0].model).toBe('deepseek-v4-pro');

    engine.postUserMessage('main', { content: '帮我做复杂工程', proMode: true });
    await engine.waitForIdle(10_000);
    expect(llm.childRequests[1].model).toBe('deepseek-v4-pro');
  });

  it('mid-run side question (answer_side_question) never interrupts the running child task', async () => {
    const sandbox = new FakeSandbox();
    const gate = makeDeferred();
    const started = makeDeferred();
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('slow-task')) {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: 'slow finished\n', stderr: '' };
      }
      return undefined;
    };
    const llm = routerLlm({
      parent: (_req, turn) =>
        turn === 1
          ? toolResult([{ name: 'dispatch_child_task', args: { goal: '执行慢速构建任务', ack: '开始执行构建。' } }])
          : toolResult([{ name: 'answer_side_question', args: { answer: '中国的首都是北京。' } }]),
      child: (_req, turn) =>
        turn === 1 ? toolResult([{ name: 'sandbox_bash', args: { command: 'slow-task' } }]) : textResult('构建已完成')
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '帮我跑一个慢速构建' });
    await started.promise;
    const taskBefore = engine.getActiveTask('main')!;
    expect(taskBefore.status).toBe('running');
    expect(engine.store.getSession('main')?.runState).toBe('executing');

    const r2 = engine.postUserMessage('main', { content: '顺便问一下，中国的首都是哪里？' });
    expect(r2.activeTaskId).toBe(taskBefore.id);

    await waitFor(
      () => engine.store.listMessages('main'),
      (msgs) => msgs.some((m) => m.isInterruptionAck && m.content.includes('北京'))
    );

    // Child still running and completely untouched!
    expect(engine.getActiveTask('main')?.id).toBe(taskBefore.id);
    expect(engine.getActiveTask('main')?.status).toBe('running');
    expect(taskBefore.steerHistory).toHaveLength(0);
    expect(engine.store.getSession('main')?.runState).toBe('executing');
    expect(sandbox.execLog.filter((e) => e.command.includes('slow-task'))).toHaveLength(1);

    gate.resolve();
    expect(await engine.waitForIdle(10_000)).toBe(true);
    expect(engine.store.getTaskRun(taskBefore.id)?.status).toBe('completed');
    expect(engine.store.getSession('main')?.runState).toBe('idle');
  }, 20_000);

  it('mid-run steer (inject) pushes directive into live steerQueue, child consumes it before next LLM turn and adopts new requirement', async () => {
    const sandbox = new FakeSandbox();
    const gate = makeDeferred();
    const started = makeDeferred();
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('slow-task')) {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: 'slow finished\n', stderr: '' };
      }
      return undefined;
    };
    let steerSeenInTurn2 = false;
    const llm = routerLlm({
      parent: (_req, turn) =>
        turn === 1
          ? toolResult([{ name: 'dispatch_child_task', args: { goal: '在端口 3000 启动预览服务器', ack: '正在启动预览服务。' } }])
          : toolResult([{ name: 'steer_active_child_task', args: { directive: '把端口改成 6005', mode: 'inject', ack: '收到，马上把端口改为 6005。' } }]),
      child: (_req, turn) => {
        if (turn === 1) return toolResult([{ name: 'sandbox_bash', args: { command: 'slow-task' } }]);
        if (turn === 2) {
          const allText = llm.childRequests[1].messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
          steerSeenInTurn2 = allText.includes('端口改成 6005') && allText.includes('实时插话');
          return toolResult([{ name: 'sandbox_write_file', args: { path: 'server-port.txt', content: 'PORT=6005' } }]);
        }
        return textResult('已按最新要求改用 6005 端口完成');
      }
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '启动预览服务' });
    await started.promise;
    const taskId = engine.getActiveTask('main')!.id;

    engine.postUserMessage('main', { content: '等等，端口改成 6005' });
    await waitFor(
      () => engine.store.getTaskRun(taskId),
      (t) => Boolean(t && t.steerHistory.length === 1 && engine.store.listMessages('main').some((m) => m.isInterruptionAck && m.content.includes('6005')))
    );

    // Before releasing gate: directive sits in live steerQueue, runState === 'steering', child still running same task.
    expect(engine.getActiveRun('main')?.steerQueue).toContain('把端口改成 6005');
    expect(engine.store.getSession('main')?.runState).toBe('steering');
    expect(engine.store.getTaskRun(taskId)?.status).toBe('running');

    gate.resolve();
    expect(await engine.waitForIdle(10_000)).toBe(true);
    expect(steerSeenInTurn2).toBe(true);
    expect(engine.getActiveRun('main')).toBeNull();
    expect(sandbox.files.get('/home/user/workspace/server-port.txt')).toBe('PORT=6005');
    expect(engine.store.getTaskRun(taskId)?.status).toBe('completed');
    expect(engine.store.getSession('main')?.runState).toBe('idle');
  }, 20_000);

  it('consecutive back-to-back interruptions (A side question + B steer in same ms) answer each once and inject steer', async () => {
    const sandbox = new FakeSandbox();
    const gate = makeDeferred();
    const started = makeDeferred();
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('slow-task')) {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: 'slow finished\n', stderr: '' };
      }
      return undefined;
    };
    const llm = routerLlm({
      parent: async (req, turn) => {
        if (turn === 1) {
          return toolResult([{ name: 'dispatch_child_task', args: { goal: '生成报告文件', ack: '开始生成报告。' } }]);
        }
        const users = req.messages.filter((m) => m.role === 'user');
        const lastUser = String(users[users.length - 1]?.content ?? '');
        if (lastUser.includes('化学式')) {
          // Simulate Turn A thinking while B is already persisted to DB before A's reply commits.
          await new Promise((r) => setTimeout(r, 40));
          return toolResult([{ name: 'answer_side_question', args: { answer: '水的化学式是 H₂O，任务继续运行。' } }]);
        }
        if (lastUser.includes('文件名改')) {
          return toolResult([
            {
              name: 'steer_active_child_task',
              args: { directive: '最终文件改名为 steered-9000.txt，内容写 STEERED_OK_9000', mode: 'inject', ack: '收到，文件名改为 steered-9000.txt。' }
            }
          ]);
        }
        return textResult('收到');
      },
      child: (_req, turn) => {
        if (turn === 1) return toolResult([{ name: 'sandbox_bash', args: { command: 'slow-task' } }]);
        if (turn === 2) {
          return toolResult([{ name: 'sandbox_write_file', args: { path: 'steered-9000.txt', content: 'STEERED_OK_9000' } }]);
        }
        return textResult('已按新文件名交付');
      }
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '帮我生成一份报告' });
    await started.promise;
    const taskId = engine.getActiveTask('main')!.id;

    // Back-to-back: both user messages land in SQLite before Turn A finishes.
    const rA = engine.postUserMessage('main', { content: '顺便问一下，水的化学式是什么？不用停下手头工作。' });
    const rB = engine.postUserMessage('main', { content: '等等，输出文件名改成 steered-9000.txt，内容加上标记。' });
    expect(rA.activeTaskId).toBe(taskId);
    expect(rB.activeTaskId).toBe(taskId);

    await waitFor(
      () => engine.store.getTaskRun(taskId),
      (t) => Boolean(t && t.steerHistory.some((s) => s.includes('steered-9000.txt'))),
      { label: 'steer directive injected' }
    );

    const msgs = engine.store.listMessages('main');
    const sideReplies = msgs.filter((m) => m.role === 'assistant' && m.content.includes('H₂O'));
    expect(sideReplies).toHaveLength(1); // A answered once; B must NOT re-answer A's question
    expect(engine.getActiveTask('main')?.id).toBe(taskId);
    expect(engine.getActiveTask('main')?.status).toBe('running');

    // Turn B's LLM context must read as A -> assistant(A reply) -> B (not A -> B unanswered).
    const bReq = llm.parentRequests.find((req) => {
      const us = req.messages.filter((m) => m.role === 'user');
      return String(us[us.length - 1]?.content ?? '').includes('文件名改');
    });
    expect(bReq).toBeTruthy();
    const convo = bReq!.messages.filter((m) => m.role !== 'system');
    expect(convo.slice(-3).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(String(convo[convo.length - 2].content)).toContain('H₂O');

    gate.resolve();
    expect(await engine.waitForIdle(10_000)).toBe(true);
    expect(engine.store.getTaskRun(taskId)?.status).toBe('completed');
    expect(sandbox.files.get('/home/user/workspace/steered-9000.txt')).toBe('STEERED_OK_9000');
    expect(engine.store.getSession('main')?.runState).toBe('idle');
  }, 20_000);

  it('batched multi-tool calls in one parent response all execute (never break after first terminal tool) and keep tool_call invariant', async () => {
    const sandbox = new FakeSandbox();
    const gate = makeDeferred();
    const started = makeDeferred();
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('slow-task')) {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: 'done\n', stderr: '' };
      }
      return undefined;
    };
    const llm = routerLlm({
      parent: (_req, turn) => {
        if (turn === 1) {
          return toolResult([{ name: 'dispatch_child_task', args: { goal: '慢速构建', ack: '开始构建。' } }]);
        }
        if (turn === 2) {
          // Two utility tool calls in one batch -> must both execute and continue with complete tool outputs.
          return toolResult(
            [
              { id: 'u1', name: 'save_memory', args: { content: '用户喜欢批处理测试记忆', category: 'preference' } },
              { id: 'u2', name: 'search_memory', args: { query: '批处理' } }
            ],
            '',
            'batch utility reasoning'
          );
        }
        if (turn === 3) {
          // Model emits BOTH side-question answer AND steer directive in one assistant response.
          return toolResult(
            [
              { id: 't1', name: 'answer_side_question', args: { answer: '顺便回复：水的化学式是 H2O。' } },
              { id: 't2', name: 'steer_active_child_task', args: { directive: '端口改成 6005', mode: 'inject', ack: '收到，端口改为 6005。' } }
            ],
            '',
            'batch terminal reasoning'
          );
        }
        return textResult('多余轮次不应发生');
      },
      child: (_req, turn) =>
        turn === 1 ? toolResult([{ name: 'sandbox_bash', args: { command: 'slow-task' } }]) : textResult('构建完成')
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '开始慢速构建' });
    await started.promise;
    const taskId = engine.getActiveTask('main')!.id;

    engine.postUserMessage('main', { content: '顺便问下化学式，另外把端口改成 6005' });
    await waitFor(
      () => engine.store.getTaskRun(taskId),
      (t) => Boolean(t && t.steerHistory.includes('端口改成 6005')),
      { label: 'batched steer delivered' }
    );

    // Utility batch persisted memory AND second LLM call received tool outputs for BOTH u1 & u2 with reasoning_content.
    expect(engine.store.listMemories().some((m) => m.content.includes('批处理测试记忆'))).toBe(true);
    const thirdReq = llm.parentRequests[2];
    const wire = toWireMessages(thirdReq.messages);
    const assistantWire = wire.find((m) => Array.isArray(m.tool_calls)) as Record<string, unknown> | undefined;
    expect(assistantWire).toBeTruthy();
    expect(assistantWire!.reasoning_content).toBe('batch utility reasoning');
    const toolIds = wire.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    expect(toolIds).toEqual(expect.arrayContaining(['u1', 'u2']));

    // Both terminal calls in batch #2 executed: side answer delivered AND steer ack delivered.
    const texts = engine.store.listMessages('main').filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(texts.some((t) => t.includes('顺便回复：水的化学式是 H2O'))).toBe(true);
    expect(texts.some((t) => t.includes('端口改为 6005'))).toBe(true);
    expect(engine.getActiveRun('main')?.steerQueue).toContain('端口改成 6005');

    gate.resolve();
    expect(await engine.waitForIdle(10_000)).toBe(true);
    expect(engine.store.getTaskRun(taskId)?.status).toBe('completed');
  }, 20_000);

  it('steer restart mode aborts old loop and starts a fresh run cleanly without stale finalizers clobbering state', async () => {
    const sandbox = new FakeSandbox();
    const gate = makeDeferred();
    const started = makeDeferred();
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd.includes('slow-task')) {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      }
      return undefined;
    };
    const llm = routerLlm({
      parent: (_req, turn) =>
        turn === 1
          ? toolResult([{ name: 'dispatch_child_task', args: { goal: '做一个浅色页面', ack: '开工' } }])
          : toolResult([{ name: 'steer_active_child_task', args: { directive: '改成深色主题', mode: 'restart', ack: '收到，改为深色主题重新执行。' } }]),
      child: (_req, turn) =>
        turn === 1 ? toolResult([{ name: 'sandbox_bash', args: { command: 'slow-task' } }]) : textResult('深色主题页面已完成')
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false, maxChildIterations: 8 });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '做一个浅色页面' });
    await started.promise;
    const firstTaskId = engine.getActiveTask('main')!.id;

    engine.postUserMessage('main', { content: '等等，换成深色主题' });
    const tasksAfterRestart = await waitFor(
      () => Promise.resolve(engine.store.listTaskRuns('main')),
      (list) => list.some((t) => t.id !== firstTaskId)
    );
    const newTask = tasksAfterRestart.find((t) => t.id !== firstTaskId)!;
    expect(engine.store.getTaskRun(firstTaskId)?.status).toBe('cancelled');
    expect(newTask.steerHistory).toContain('改成深色主题');

    gate.resolve();
    expect(await engine.waitForIdle(10_000)).toBe(true);

    expect(engine.store.getTaskRun(newTask!.id)?.status).toBe('completed');
    expect(engine.getActiveTask('main')).toBeNull();
    expect(engine.store.getSession('main')?.runState).toBe('idle');

    // New run's initial task message includes the steer update block.
    const secondRunInitial = llm.childRequests
      .flatMap((r) => r.messages)
      .find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('用户的更新要求'));
    expect(secondRunInitial).toBeDefined();
    expect(secondRunInitial && typeof secondRunInitial.content === 'string' && secondRunInitial.content.includes('改成深色主题')).toBe(true);

    // Cancelled old run must NOT produce a child_executor failure message in the timeline.
    const failureMsgs = engine.store.listMessages('main').filter((m) => m.channel === 'child_executor' && m.content.includes('没能完成'));
    expect(failureMsgs).toHaveLength(0);
  }, 20_000);

  it('stop cancels in-flight child, marks running action failed, and suppresses queued pre-stop parent turns from resurrecting tasks', async () => {
    const sandbox = new FakeSandbox();
    let childCommandStarted = false;
    sandbox.hooks.onExec = async (cmd) => {
      if (cmd === 'hang-forever') {
        childCommandStarted = true;
        return new Promise(() => {}); // hangs forever; engine raceAbort must reject via AbortSignal
      }
      return undefined;
    };
    const llm = routerLlm({
      parent: (_req, turn) => {
        if (turn === 1) return toolResult([{ name: 'dispatch_child_task', args: { goal: '长任务', ack: '开始长任务' } }]);
        return new Promise((resolve) => setTimeout(() => resolve(toolResult([{ name: 'dispatch_child_task', args: { goal: '排队任务不应执行', ack: '排队开始' } }])), 120));
      },
      child: () => toolResult([{ name: 'sandbox_bash', args: { command: 'hang-forever' } }])
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    // Turn 1 dispatches child; turn 2 is queued with a 120ms delay; Stop arrives while turn 2 is in flight.
    engine.postUserMessage('main', { content: '跑长任务' });
    await waitFor(() => childCommandStarted, (v) => v === true);
    engine.postUserMessage('main', { content: '顺便补充一条排队消息' });
    await new Promise((r) => setTimeout(r, 10)); // turn 2 now inside slow LLM call
    engine.stopSession('main');

    expect(await engine.waitForIdle(5_000)).toBe(true);
    // Only ONE task ever existed (the cancelled one); turn 2 never dispatched a new child after Stop!
    const tasks = engine.store.listTaskRuns('main');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].status).toBe('cancelled');
    const frames = tasks[0].actions.filter((a) => a.toolName === 'sandbox_bash');
    expect(frames[0].status).toBe('failed');
    expect(engine.store.getSession('main')?.runState).toBe('idle');
    expect(engine.getActiveTask('main')).toBeNull();
  });

  it('passes the child run AbortSignal into sandbox.execCommand so Stop terminates guest processes', async () => {
    const sandbox = new FakeSandbox();
    let bashSignal: AbortSignal | undefined;
    let bashStarted = false;
    sandbox.hooks.onExec = (command, options) => {
      if (command !== 'run-long-task') return undefined;
      bashStarted = true;
      bashSignal = options?.signal;
      return new Promise((resolve, reject) => {
        const finishAbort = () => {
          options?.signal?.removeEventListener('abort', finishAbort);
          resolve({ exitCode: 143, stdout: '', stderr: 'Command aborted' });
        };
        if (options?.signal?.aborted) return finishAbort();
        options?.signal?.addEventListener('abort', finishAbort, { once: true });
      });
    };
    const llm = routerLlm({
      parent: () => toolResult([{ name: 'dispatch_child_task', args: { goal: '长命令', ack: '开始' } }]),
      child: () => toolResult([{ name: 'sandbox_bash', args: { command: 'run-long-task' } }])
    });
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);

    engine.postUserMessage('main', { content: '执行长命令' });
    await waitFor(() => bashStarted, (v) => v === true);
    expect(bashSignal).toBeInstanceOf(AbortSignal);
    expect(bashSignal?.aborted).toBe(false);

    engine.stopSession('main');
    expect(bashSignal?.aborted).toBe(true);
    expect(await engine.waitForIdle(5_000)).toBe(true);
    expect(engine.store.getSession('main')?.runState).toBe('idle');
    expect(engine.store.listTaskRuns('main').map((t) => t.status)).toEqual(['cancelled']);
  }, 15_000);

  it('detects repeated identical tool-call loops and respects max iteration budget with final toolChoice:none summary', async () => {
    const sandbox = new FakeSandbox();
    const loopLlm = new ScriptedLlm([], toolResult([{ name: 'sandbox_bash', args: { command: 'echo same', timeoutSeconds: 7 } }]));
    const { engine } = createEngine(sandbox, loopLlm, {}, { autoMemoryExtraction: false, maxChildIterations: 20 });
    trackEngine(engine);
    const task = engine.dispatchChildTask('main', { goal: '循环测试' });
    await engine.waitForIdle(10_000);
    const saved = engine.store.getTaskRun(task.id)!;
    expect(saved.status).toBe('failed');
    expect(saved.error).toMatch(/Loop detected/i);
    expect(engine.store.getSession('main')?.runState).toBe('error');

    let n = 0;
    const budgetLlm = new ScriptedLlm([], (req) => {
      if (req.toolChoice === 'none') return textResult('已达到迭代上限，部分完成。');
      n += 1;
      return toolResult([{ name: 'sandbox_bash', args: { command: `echo step-${n}` } }]);
    });
    const { engine: e3 } = createEngine(new FakeSandbox(), budgetLlm, {}, { autoMemoryExtraction: false, maxChildIterations: 3 });
    trackEngine(e3);
    const t3 = e3.dispatchChildTask('main', { goal: '预算测试' });
    expect(await e3.waitForIdle(10_000)).toBe(true);
    const st3 = e3.store.getTaskRun(t3.id)!;
    expect(st3.status).toBe('completed');
    expect(st3.finalSummary).toContain('迭代上限');
    expect(budgetLlm.requests.at(-1)?.toolChoice).toBe('none');
  });
});

describe('Parent personal-agent tools (memory, goals, automations) & SSE streaming deltas', () => {
  it('parent save_memory + multi-turn tool call loop preserves reasoning_content and streams reply via message.delta', async () => {
    const sandbox = new FakeSandbox();
    const llm = new ScriptedLlm([
      toolResult([{ name: 'save_memory', args: { content: '用户喜欢简洁的回复风格', category: 'preference', pinned: true } }], '', '我决定先保存记忆'),
      textResult('已经帮你记住啦：你喜欢简洁的回复风格，我以后都会照做！这是一句足够长的测试回复用来触发流式 delta。')
    ]);
    const { engine } = createEngine(sandbox, llm, {}, { autoMemoryExtraction: false });
    trackEngine(engine);
    const events: RealtimeEvent[] = collectEvents(engine);

    engine.postUserMessage('main', { content: '以后回复我尽量简洁一点' });
    expect(await engine.waitForIdle(10_000)).toBe(true);

    const mems = engine.store.listMemories();
    expect(mems.some((m) => m.content === '用户喜欢简洁的回复风格' && m.pinned)).toBe(true);

    expect(llm.requests).toHaveLength(2);
    const secondMsgs = llm.requests[1].messages;
    const aMsg = secondMsgs.find((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect(aMsg?.reasoning_content).toBe('我决定先保存记忆');
    expect(secondMsgs.some((m) => m.role === 'tool' && m.content.includes('memoryId'))).toBe(true);

    const finalMsg = engine.store.listMessages('main').find((m) => m.role === 'assistant')!;
    expect(finalMsg.channel).toBe('parent_coordinator');
    const deltas = events.filter((e) => e.type === 'message.delta' && e.messageId === finalMsg.id);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((d) => (d.type === 'message.delta' ? d.delta : '')).join('')).toBe(finalMsg.content);
    expect(engine.store.getSession('main')?.runState).toBe('idle');
  });

  it('manage_goal and manage_automation tools execute end-to-end with validation feedback', async () => {
    const sandbox = new FakeSandbox();
    const { engine } = createEngine(
      sandbox,
      new ScriptedLlm([
        toolResult([
          { name: 'manage_goal', args: { action: 'create', title: '半年内发布开源项目', description: 'MIT 协议开源' } }
        ]),
        (req) => {
          const toolMsg = req.messages.filter((m) => m.role === 'tool').at(-1) as { content: string };
          const goalId = (JSON.parse(toolMsg.content) as { goal: { id: string } }).goal.id;
          return toolResult([
            { name: 'manage_goal', args: { action: 'add_note', goalId, note: '已完成基础架构设计' } },
            { name: 'manage_automation', args: { action: 'create', name: '晨间简报', cronExpression: 'invalid-cron', prompt: '汇报今日计划' } }
          ]);
        },
        (req) => {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool') as Array<{ content: string }>;
          expect(toolMsgs.some((t) => t.content.includes('Invalid cron'))).toBe(true);
          return toolResult([{ name: 'manage_automation', args: { action: 'create', name: '晨间简报', cronExpression: '0 8 * * *', prompt: '汇报今日计划' } }]);
        },
        textResult('已创建长期目标并记录了进展，同时为你设定了每天 8 点的晨间简报定时任务。')
      ]),
      {},
      { autoMemoryExtraction: false, enableCron: true }
    );
    trackEngine(engine);

    engine.postUserMessage('main', { content: '帮我建个长期目标并设置每天 8 点晨间简报' });
    expect(await engine.waitForIdle(10_000)).toBe(true);

    const goals = engine.store.listGoals();
    expect(goals).toHaveLength(1);
    expect(goals[0].title).toBe('半年内发布开源项目');
    expect(goals[0].progressNotes.map((n) => n.note)).toContain('已完成基础架构设计');

    const autos = engine.store.listAutomations();
    expect(autos).toHaveLength(1);
    expect(autos[0].cronExpression).toBe('0 8 * * *');
    expect(autos[0].enabled).toBe(true);
    expect(engine.scheduledAutomationIds).toContain(autos[0].id);

    engine.updateAutomation(autos[0].id, { enabled: false });
    expect(engine.scheduledAutomationIds).not.toContain(autos[0].id);
    engine.updateAutomation(autos[0].id, { enabled: true });
    expect(engine.scheduledAutomationIds).toContain(autos[0].id);
    engine.deleteAutomation(autos[0].id);
    expect(engine.scheduledAutomationIds).toHaveLength(0);
  });

  it('real node-cron scheduler fires enabled automation, records trace message & dispatches child task, and skips busy session', async () => {
    const sandbox = new FakeSandbox();
    let childCalls = 0;
    let busyGate: ReturnType<typeof makeDeferred> | null = null;
    const llm: LlmClient = {
      async complete(req) {
        if (req.jsonMode) return textResult('{"memories":[]}');
        if (req.tools?.some((t) => t.function.name === 'sandbox_bash')) {
          childCalls += 1;
          if (busyGate) await busyGate.promise;
          return textResult('定时任务执行完成');
        }
        return textResult('{}');
      }
    };
    const { engine } = createEngine(sandbox, llm, {}, { enableCron: true, autoMemoryExtraction: false });
    trackEngine(engine);

    const auto = engine.createAutomation({
      name: '每秒心跳测试',
      cronExpression: '*/1 * * * * *',
      prompt: '写一个心跳记录文件',
      targetSessionId: 'main'
    });
    expect(engine.scheduledAutomationIds).toContain(auto.id);

    await waitFor(
      () => engine.store.getAutomation(auto.id),
      (a) => Boolean(a?.lastRunAt) && engine.store.listTaskRuns('main').length >= 1,
      { timeoutMs: 5000, intervalMs: 100, label: 'cron fired' }
    );

    const msgs = engine.store.listMessages('main');
    expect(msgs.some((m) => m.channel === 'automation' && m.content.includes('每秒心跳测试'))).toBe(true);
    await engine.waitForIdle(10_000);
    expect(childCalls).toBeGreaterThanOrEqual(1);

    // Pause automation so background cron ticks do not fire during the busy-skip assertion.
    engine.updateAutomation(auto.id, { enabled: false });
    expect(engine.scheduledAutomationIds).not.toContain(auto.id);

    busyGate = makeDeferred();
    engine.dispatchChildTask('main', { goal: '占位长任务' });
    await new Promise((r) => setTimeout(r, 20));
    const before = engine.store.listTaskRuns('main').length;
    const wakes = sandbox.ensureReadyCalls;
    const trig = await engine.triggerAutomation(auto.id);
    expect(sandbox.ensureReadyCalls).toBe(wakes + 1);
    expect(trig.ok).toBe(false);
    expect(trig.outcome).toBe('skipped: target session busy');
    expect(engine.store.listTaskRuns('main')).toHaveLength(before);
    expect(engine.store.getAutomation(auto.id)?.lastOutcome).toContain('skipped');
    busyGate.resolve();
  }, 20_000);
});
