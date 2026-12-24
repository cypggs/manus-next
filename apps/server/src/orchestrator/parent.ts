import type { ChatMessage, MemoryRecord } from '@manus-next/shared';
import { isMemoryCategory } from './memory.js';
import type { LlmMessage, LlmToolCall } from './llm.js';
import { buildParentSystemPrompt } from './prompts.js';
import {
  PARENT_TERMINAL_TOOLS,
  parentToolsFor
} from './tools.js';
import type { OrchestratorEngine } from './engine.js';
import {
  bool,
  errorMessage,
  newId,
  optStr,
  parseToolArgs,
  sleep,
  str,
  truncateEnd,
  truncateMiddle
} from './util.js';

export interface ParentTurnOptions {
  proMode: boolean;
  signal: AbortSignal;
  /** Stop-generation epoch captured when the user message was accepted. */
  epoch?: number;
}

const MAX_PARENT_TOOL_ROUNDS = 5;

function canSpeak(engine: OrchestratorEngine, sessionId: string, opts: ParentTurnOptions): boolean {
  return (
    !opts.signal.aborted &&
    !engine.isClosed &&
    engine.isStopEpochCurrent(sessionId, opts.epoch) &&
    Boolean(engine.store.getSession(sessionId))
  );
}

/**
 * Stream a front-desk reply over SSE (`message.delta`) and then persist the canonical
 * `ChatMessage` under the SAME id so `message.created` replaces any streaming bubble cleanly.
 */
export async function deliverCoordinatorReply(
  engine: OrchestratorEngine,
  sessionId: string,
  text: string,
  opts: { isInterruptionAck?: boolean; signal?: AbortSignal; immediate?: boolean } = {}
): Promise<ChatMessage | null> {
  const content = text.trim();
  if (!content) return null;
  if (opts.immediate || content.length <= 28) {
    return engine.addMessage({
      sessionId,
      role: 'assistant',
      channel: 'parent_coordinator',
      content,
      isInterruptionAck: opts.isInterruptionAck ?? false
    });
  }
  const messageId = newId('msg');
  const chunks: string[] = [];
  for (let i = 0; i < content.length; i += 24) chunks.push(content.slice(i, i + 24));
  const delay = Math.min(10, Math.floor(160 / Math.max(chunks.length, 1)));
  for (const delta of chunks) {
    if (opts.signal?.aborted || engine.isClosed) break;
    engine.broadcast({ type: 'message.delta', sessionId, messageId, channel: 'parent_coordinator', delta });
    if (delay > 0) {
      try {
        await sleep(delay, opts.signal);
      } catch {
        break;
      }
    }
  }
  if (!engine.isClosed && engine.store.getSession(sessionId)) {
    return engine.addMessage({
      id: messageId,
      sessionId,
      role: 'assistant',
      channel: 'parent_coordinator',
      content,
      isInterruptionAck: opts.isInterruptionAck ?? false
    });
  }
  return null;
}

function historyToLlmMessages(history: ChatMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of history) {
    if (m.role === 'system') continue; // UI status notices are already reflected in the system prompt snapshot.
    const text = m.content.trim();
    if (!text) continue;
    if (m.role === 'user') {
      const att = m.attachments?.length
        ? `\n[用户附件] ${m.attachments.map((a) => `${a.name} (${a.sandboxPath ?? a.downloadUrl})`).join('，')}`
        : '';
      out.push({ role: 'user', content: text + att });
    } else {
      out.push({ role: 'assistant', content: text });
    }
  }
  return out;
}

function compactJson(value: unknown, max = 5000): string {
  return truncateMiddle(JSON.stringify(value), max);
}

async function runUtilityTool(
  engine: OrchestratorEngine,
  sessionId: string,
  call: LlmToolCall
): Promise<string> {
  const name = call.function.name;
  const a = parseToolArgs(call.function.arguments);
  try {
    if ('__raw' in a) return compactJson({ ok: false, error: 'Tool arguments must be valid JSON.' });
    switch (name) {
      case 'save_memory': {
        const content = str(a.content).trim();
        if (!content) return compactJson({ ok: false, error: 'content is required' });
        const category: MemoryRecord['category'] = isMemoryCategory(a.category) ? a.category : 'fact';
        const { memory, created } = engine.saveMemory({
          category,
          content,
          pinned: bool(a.pinned),
          sourceSessionId: sessionId
        });
        return compactJson({ ok: true, memoryId: memory.id, created, content: memory.content });
      }

      case 'search_memory': {
        const query = str(a.query).trim();
        const hits = query ? engine.store.searchMemories(query, 8) : engine.store.listMemories().slice(0, 8);
        return compactJson({
          ok: true,
          count: hits.length,
          memories: hits.map((m) => ({ id: m.id, category: m.category, content: m.content, pinned: m.pinned }))
        });
      }

      case 'manage_goal': {
        const action = str(a.action);
        const goalId = str(a.goalId);
        switch (action) {
          case 'list':
            return compactJson({ ok: true, goals: engine.store.listGoals() });
          case 'create': {
            const title = str(a.title).trim();
            if (!title) return compactJson({ ok: false, error: 'title is required for create' });
            const g = engine.createGoal({ title, description: optStr(a.description) });
            return compactJson({ ok: true, goal: g });
          }
          case 'update': {
            if (!goalId) return compactJson({ ok: false, error: 'goalId is required' });
            const g = engine.store.updateGoal(goalId, {
              ...(a.title !== undefined ? { title: str(a.title) } : {}),
              ...(a.description !== undefined ? { description: str(a.description) } : {})
            });
            return g ? compactJson({ ok: true, goal: g }) : compactJson({ ok: false, error: `Goal not found: ${goalId}` });
          }
          case 'add_note': {
            if (!goalId || !str(a.note).trim()) return compactJson({ ok: false, error: 'goalId and note are required' });
            const g = engine.store.updateGoal(goalId, { note: str(a.note) });
            return g ? compactJson({ ok: true, goalId: g.id, progressNotes: g.progressNotes.slice(-3) }) : compactJson({ ok: false, error: `Goal not found: ${goalId}` });
          }
          case 'complete': {
            if (!goalId) return compactJson({ ok: false, error: 'goalId is required' });
            const g = engine.store.updateGoal(goalId, { status: 'completed', ...(a.note ? { note: str(a.note) } : {}) });
            return g ? compactJson({ ok: true, goal: { id: g.id, status: g.status } }) : compactJson({ ok: false, error: `Goal not found: ${goalId}` });
          }
          case 'delete': {
            if (!goalId) return compactJson({ ok: false, error: 'goalId is required' });
            return compactJson({ ok: engine.store.deleteGoal(goalId) });
          }
          default:
            return compactJson({ ok: false, error: `Unsupported manage_goal action: ${action}` });
        }
      }

      case 'manage_automation': {
        const action = str(a.action);
        const id = str(a.automationId);
        switch (action) {
          case 'list':
            return compactJson({ ok: true, automations: engine.store.listAutomations() });
          case 'create': {
            const automation = engine.createAutomation({
              name: str(a.name),
              cronExpression: str(a.cronExpression),
              prompt: str(a.prompt),
              targetSessionId: optStr(a.targetSessionId) ?? sessionId
            });
            return compactJson({ ok: true, automation });
          }
          case 'update': {
            if (!id) return compactJson({ ok: false, error: 'automationId is required' });
            const patch: Parameters<OrchestratorEngine['updateAutomation']>[1] = {};
            if (typeof a.name === 'string') patch.name = a.name;
            if (typeof a.cronExpression === 'string') patch.cronExpression = a.cronExpression;
            if (typeof a.prompt === 'string') patch.prompt = a.prompt;
            if (typeof a.targetSessionId === 'string') patch.targetSessionId = a.targetSessionId;
            const automation = engine.updateAutomation(id, patch);
            return automation ? compactJson({ ok: true, automation }) : compactJson({ ok: false, error: `Automation not found: ${id}` });
          }
          case 'enable':
          case 'disable': {
            if (!id) return compactJson({ ok: false, error: 'automationId is required' });
            const automation = engine.updateAutomation(id, { enabled: action === 'enable' });
            return automation ? compactJson({ ok: true, automation }) : compactJson({ ok: false, error: `Automation not found: ${id}` });
          }
          case 'delete':
            if (!id) return compactJson({ ok: false, error: 'automationId is required' });
            return compactJson({ ok: engine.deleteAutomation(id) });
          case 'run_now': {
            if (!id) return compactJson({ ok: false, error: 'automationId is required' });
            return compactJson(await engine.triggerAutomation(id));
          }
          default:
            return compactJson({ ok: false, error: `Unsupported manage_automation action: ${action}` });
        }
      }

      default:
        return compactJson({ ok: false, error: `Unknown coordinator tool: ${name}` });
    }
  } catch (err) {
    return compactJson({ ok: false, error: errorMessage(err) });
  }
}

async function runTerminalTool(
  engine: OrchestratorEngine,
  sessionId: string,
  call: LlmToolCall,
  opts: ParentTurnOptions
): Promise<boolean> {
  const name = call.function.name;
  const a = parseToolArgs(call.function.arguments);
  const isAck = () => Boolean(engine.getActiveTask(sessionId));

  if (name === 'answer_side_question') {
    const answer = str(a.answer).trim() || '我这边还在照常推进，有新进展会第一时间告诉你。';
    await deliverCoordinatorReply(engine, sessionId, answer, {
      isInterruptionAck: true,
      signal: opts.signal
    });
    return true;
  }

  if (name === 'steer_active_child_task') {
    const directive = str(a.directive).trim() || str(a.goal).trim();
    const mode: 'inject' | 'restart' = a.mode === 'restart' ? 'restart' : 'inject';
    const ack =
      str(a.ack).trim() ||
      (mode === 'restart' ? '收到，我按新的要求重新调整执行。' : '收到，我马上把这条补充同步到正在执行的任务里。');
    if (!canSpeak(engine, sessionId, opts)) return true;
    engine.addMessage({
      sessionId,
      role: 'assistant',
      channel: 'parent_coordinator',
      content: ack,
      isInterruptionAck: true
    });
    if (!directive) return true;
    const steered = engine.steerActiveTask(sessionId, directive, mode);
    // The task may have finished naturally in the exact window between LLM decision and execution.
    // Never silently drop the user's adjustment; explicit Stop sets signal.aborted / bumps epoch
    // so canSpeak() prevents resurrecting tasks cancelled by Stop.
    if (!steered && !engine.getActiveTask(sessionId) && canSpeak(engine, sessionId, opts)) {
      try {
        engine.dispatchChildTask(sessionId, {
          goal: directive,
          context: '用户刚发来的实时调整/追加要求（此前任务已结束）。'
        });
      } catch {
        /* a concurrent run may have claimed the session — best effort */
      }
    }
    return true;
  }

  if (name === 'cancel_active_child_task') {
    const ack = str(a.ack).trim() || '好的，我已经把当前正在执行的任务停下来了。';
    engine.cancelActive(sessionId, 'stop', { announce: false });
    if (!engine.isClosed && engine.store.getSession(sessionId)) {
      engine.setRunState(sessionId, 'idle', null);
      await deliverCoordinatorReply(engine, sessionId, ack, { isInterruptionAck: true, immediate: true });
    }
    return true;
  }

  if (name === 'dispatch_child_task') {
    const goal = str(a.goal).trim();
    const ack = str(a.ack).trim() || '好的，我这就开始在电脑上处理，进展会实时同步给你。';
    if (!goal) {
      await deliverCoordinatorReply(engine, sessionId, '你希望我具体帮你做什么？可以再多告诉我一点细节。', {
        isInterruptionAck: isAck(),
        signal: opts.signal
      });
      return true;
    }
    if (!canSpeak(engine, sessionId, opts)) return true;

    const existing = engine.getActiveTask(sessionId);
    if (existing) {
      // A concurrent turn (or automation) started a task while this turn was reasoning.
      engine.steerActiveTask(sessionId, goal, 'inject');
      engine.addMessage({
        sessionId,
        role: 'assistant',
        channel: 'parent_coordinator',
        content: ack,
        isInterruptionAck: true
      });
      return true;
    }

    engine.addMessage({
      sessionId,
      role: 'assistant',
      channel: 'parent_coordinator',
      content: ack,
      isInterruptionAck: false
    });
    try {
      engine.dispatchChildTask(sessionId, {
        goal,
        context: optStr(a.context),
        workspaceSubdir: optStr(a.workspaceSubdir),
        useProModel: opts.proMode || bool(a.useProModel)
      });
    } catch (err) {
      if (!canSpeak(engine, sessionId, opts)) return true;
      const activeNow = engine.getActiveTask(sessionId);
      if (activeNow) {
        engine.steerActiveTask(sessionId, goal, 'inject');
      } else {
        engine.addMessage({
          sessionId,
          role: 'assistant',
          channel: 'parent_coordinator',
          content: `抱歉，刚才没能启动执行任务：${truncateEnd(errorMessage(err), 200)}。你可以再发一次或换个说法。`,
          isInterruptionAck: false
        });
      }
    }
    return true;
  }

  if (name === 'reply_directly') {
    const text = str(a.text).trim() || str(a.answer).trim() || str(a.content).trim();
    if (text) {
      await deliverCoordinatorReply(engine, sessionId, text, { isInterruptionAck: isAck(), signal: opts.signal });
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Parent Agent (Coordinator Channel) single turn.
 * - Serialised per session by OrchestratorEngine; never blocks the child loop.
 * - Answers chit-chat / side questions directly (streaming SSE deltas + persisted message).
 * - Executes utility tools (memory / goals / automations) in a DeepSeek-V4-safe multi-turn loop
 *   (preserving `reasoning_content` on every assistant message that carries `tool_calls`).
 * - Dispatches / steers / cancels child tasks through terminal coordinator tools.
 */
export async function runParentTurn(
  engine: OrchestratorEngine,
  sessionId: string,
  userMessage: ChatMessage,
  opts: ParentTurnOptions
): Promise<void> {
  if (!canSpeak(engine, sessionId, opts)) return;

  const activeAtStart = engine.getActiveTask(sessionId);
  if (!activeAtStart) {
    const cur = engine.store.getSession(sessionId);
    if (cur && (cur.runState === 'idle' || cur.runState === 'error' || cur.runState === 'thinking')) {
      engine.setRunState(sessionId, 'thinking', null);
    }
  }

  let lastText = '';
  try {
    const session = engine.store.getSession(sessionId)!;
    const activeTask = engine.getActiveTask(sessionId);
    const systemPrompt = buildParentSystemPrompt({
      sessionKind: session.kind,
      sessionTitle: session.title,
      memories: engine.store.relevantMemories(userMessage.content, 12),
      goals: engine.store.listGoals(),
      automations: engine.store.listAutomations(),
      activeTask,
      recentTasks: engine.store.listTaskRuns(sessionId, 4),
      sandbox: engine.sandbox.getInfo(),
      now: new Date()
    });

    // Build an unambiguous dialogue prefix for THIS user message:
    // - Exclude user messages that arrived AFTER userMessage (they belong to later queued turns).
    // - Include assistant/system replies produced by earlier serialized turns even if their DB
    //   sequence number landed after userMessage (e.g. A and B arrive back-to-back; Turn A replies
    //   to A after B is already persisted). Placing those replies right before userMessage keeps
    //   the transcript in natural A -> reply(A) -> B order so the model never re-answers A on B's turn.
    const recent = engine.store.listMessages(sessionId, engine.opts.parentHistoryLimit + 32);
    let idx = -1;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (recent[i].id === userMessage.id) {
        idx = i;
        break;
      }
    }
    const ordered =
      idx >= 0
        ? [...recent.slice(0, idx), ...recent.slice(idx + 1).filter((m) => m.role !== 'user'), userMessage]
        : recent.slice(-(engine.opts.parentHistoryLimit + 1));
    const sliced = ordered.slice(-engine.opts.parentHistoryLimit);
    const messages: LlmMessage[] = [{ role: 'system', content: systemPrompt }, ...historyToLlmMessages(sliced)];

    // Freeze tool exposure for this turn: when a child is running we expose steering tools;
    // otherwise dispatch + personal-agent tools. Handlers re-check live state defensively.
    const tools = parentToolsFor(Boolean(activeAtStart));

    for (let round = 0; round < MAX_PARENT_TOOL_ROUNDS; round++) {
      if (!canSpeak(engine, sessionId, opts)) return;
      const res = await engine.llm.complete(
        {
          model: engine.config.parentModel,
          messages,
          tools,
          toolChoice: 'auto',
          temperature: 0.3
        },
        { signal: opts.signal }
      );

      if (!canSpeak(engine, sessionId, opts)) return;

      if (res.content && res.content.trim()) lastText = res.content.trim();

      if (!res.tool_calls.length) {
        const fallback = activeTask
          ? '我这边一切正常，后台任务仍在继续执行，有新进展会马上告诉你。'
          : '收到！请问还有什么我可以帮你的吗？';
        await deliverCoordinatorReply(engine, sessionId, lastText || fallback, {
          isInterruptionAck: Boolean(engine.getActiveTask(sessionId)) || Boolean(activeAtStart),
          signal: opts.signal
        });
        return;
      }

      // DeepSeek V4 invariant: assistant messages with tool_calls always carry reasoning_content.
      messages.push({
        role: 'assistant',
        content: res.content ?? '',
        reasoning_content: res.reasoning_content ?? '',
        tool_calls: res.tool_calls
      });

      // DeepSeek V4 may emit multiple tool calls in ONE assistant message (e.g. both
      // answer_side_question for a queued side question and steer_active_child_task for a
      // parameter change). Execute EVERY tool call in the batch and append matching `tool`
      // responses for all of them — never `break` early and silently drop later directives.
      let terminalHandled = false;
      for (const call of res.tool_calls) {
        if (!canSpeak(engine, sessionId, opts)) return;
        if (PARENT_TERMINAL_TOOLS.has(call.function.name) || call.function.name === 'reply_directly') {
          const handled = await runTerminalTool(engine, sessionId, call, opts);
          if (handled) terminalHandled = true;
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: handled
              ? JSON.stringify({ ok: true, tool: call.function.name })
              : JSON.stringify({ ok: false, error: `Tool ${call.function.name} could not be handled.` })
          });
          continue;
        }
        const output = await runUtilityTool(engine, sessionId, call);
        messages.push({ role: 'tool', tool_call_id: call.id, content: output });
      }

      if (terminalHandled) return;
      if (opts.signal.aborted) return;
    }

    // Tool budget exhausted: respond with whatever context we gathered.
    if (canSpeak(engine, sessionId, opts)) {
      await deliverCoordinatorReply(engine, sessionId, lastText || '我已经帮你处理好相关设置了，还需要我做点什么吗？', {
        isInterruptionAck: Boolean(engine.getActiveTask(sessionId)),
        signal: opts.signal
      });
    }
  } catch (err) {
    if (!canSpeak(engine, sessionId, opts)) return;
    console.error('[orchestrator] parent turn failed:', errorMessage(err));
    if (canSpeak(engine, sessionId, opts)) {
      await deliverCoordinatorReply(
        engine,
        sessionId,
        '抱歉，我刚刚思考时网络好像卡了一下。你可以再发一次，我会马上接着处理。',
        { isInterruptionAck: Boolean(engine.getActiveTask(sessionId)), immediate: true }
      );
    }
  } finally {
    if (!engine.isClosed && engine.store.getSession(sessionId) && engine.isStopEpochCurrent(sessionId, opts.epoch)) {
      const cur = engine.store.getSession(sessionId)!;
      const liveChild = engine.getActiveTask(sessionId);
      if (!liveChild && (cur.runState === 'thinking' || (!opts.signal.aborted && cur.runState === 'steering'))) {
        engine.setRunState(sessionId, 'idle', null);
      } else if (liveChild && cur.runState === 'thinking') {
        engine.setRunState(sessionId, 'executing', truncateEnd(liveChild.goal, 80));
      }
    }
  }
}
