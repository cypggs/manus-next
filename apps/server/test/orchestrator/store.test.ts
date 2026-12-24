import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrchestratorStore, buildMemoryQuery } from '../../src/orchestrator/store.js';
import {
  areMemoriesDuplicate,
  extractMemories,
  parseMemoryExtractionJson
} from '../../src/orchestrator/memory.js';
import { parseSkillScan } from '../../src/orchestrator/skills.js';
import { isValidCron } from '../../src/orchestrator/automations.js';
import { resolveSandboxPath } from '../../src/orchestrator/util.js';
import { ScriptedLlm, textResult } from './helpers.js';

const tmpDirs: string[] = [];
const openStores: OrchestratorStore[] = [];

function makeDb(): { store: OrchestratorStore; dbPath: string; dir: string } {
  const dir = fs.mkdtempSync(path.join('/tmp', 'manus-next-store-test-'));
  tmpDirs.push(dir);
  const dbPath = path.join(dir, 'nested', 'manus-next.db');
  const store = new OrchestratorStore(dbPath);
  openStores.push(store);
  return { store, dbPath, dir };
}

afterEach(() => {
  for (const s of openStores.splice(0)) s.close();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('database privacy permissions', () => {
  it('creates parent directories as 0700 and chmods an existing database to 0600', () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'manus-next-perm-test-'));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'private', 'manus-next.db');
    const s1 = new OrchestratorStore(dbPath);
    s1.close();
    expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);

    // Simulate a pre-existing permissive DB from an older install.
    fs.chmodSync(dbPath, 0o644);
    const s2 = new OrchestratorStore(dbPath);
    openStores.push(s2);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
  });
});

describe('OrchestratorStore — SQLite persistence & sessions', () => {
  it('auto-initializes pinned main session idempotently and supports side-chat lifecycle', () => {
    const { store, dbPath } = makeDb();
    const sessions = store.listSessions();
    expect(sessions[0].id).toBe('main');
    expect(sessions[0].kind).toBe('main');
    expect(sessions[0].pinned).toBe(true);

    const side = store.createSideSession('  网页重构讨论  ');
    expect(side.kind).toBe('side');
    expect(side.title).toBe('网页重构讨论');
    expect(side.pinned).toBe(false);
    expect(side.workspaceSubdir).toBe('/home/user/workspace');

    const updated = store.updateSession(side.id, { title: '新名字' });
    expect(updated?.title).toBe('新名字');

    // Messages & previews
    const m1 = store.createMessage({ sessionId: side.id, role: 'user', channel: 'user', content: '帮我看看首页配色' });
    const m2 = store.createMessage({
      sessionId: side.id,
      role: 'assistant',
      channel: 'parent_coordinator',
      content: '收到，后台任务继续，回答如下',
      isInterruptionAck: true,
      taskRunId: 'task_x',
      attachments: [{ id: 'a1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 3, downloadUrl: '/api/sandbox/files/content?path=a.txt' }]
    });
    expect(m2.isInterruptionAck).toBe(true);
    expect(store.listMessages(side.id).map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(store.getSession(side.id)?.lastMessagePreview).toContain('收到');
    expect(store.listMessages(side.id)[1].attachments?.[0].name).toBe('a.txt');

    // Reopen from disk — persistence survives process restart and main stays unique.
    store.close();
    const reopened = new OrchestratorStore(dbPath);
    openStores.push(reopened);
    expect(reopened.listSessions().filter((s) => s.kind === 'main')).toHaveLength(1);
    expect(reopened.listMessages(side.id)).toHaveLength(2);
    expect(reopened.deleteSession('main')).toBe(false);
    expect(reopened.deleteSession(side.id)).toBe(true);
    expect(reopened.getSession(side.id)).toBeNull();
    expect(reopened.listMessages(side.id)).toHaveLength(0);
  });

  it('persists task runs (planSteps, actions, steerHistory), artifacts, goals and automations; recovers interrupted runs on boot', () => {
    const { store, dbPath } = makeDb();
    const task = {
      id: 'task_1',
      sessionId: 'main',
      goal: '搭建网站',
      status: 'running' as const,
      planSteps: [{ id: 's0', index: 0, title: '设计', status: 'in_progress' as const }],
      actions: [
        {
          id: 'act_1',
          taskRunId: 'task_1',
          sessionId: 'main',
          category: 'bash' as const,
          toolName: 'sandbox_bash',
          label: '执行命令',
          status: 'running' as const,
          inputPreview: '{"command":"npm run build"}',
          startedAt: new Date().toISOString()
        }
      ],
      steerHistory: ['换成深色'],
      finalSummary: null,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null
    };
    store.createTaskRun(task, { model: 'deepseek-flash' });
    store.updateSession('main', { runState: 'executing', activeTaskTitle: '搭建网站' }, false);

    store.createArtifact({
      id: 'art_1',
      sessionId: 'main',
      taskRunId: 'task_1',
      title: '首页',
      kind: 'html',
      sandboxPath: '/home/user/workspace/index.html',
      mimeType: 'text/html',
      sizeBytes: 123,
      previewUrl: '/api/sandbox/files/content?path=%2Fhome%2Fuser%2Fworkspace%2Findex.html&raw=1',
      downloadUrl: '/api/sandbox/files/content?path=%2Fhome%2Fuser%2Fworkspace%2Findex.html&raw=1',
      createdAt: new Date().toISOString()
    });

    const goal = store.createGoal({ title: '上线个人博客', description: '三个月内完成' });
    store.updateGoal(goal.id, { note: '已完成域名备案' });
    store.updateGoal(goal.id, { status: 'completed' });
    expect(store.getGoal(goal.id)?.status).toBe('completed');
    expect(store.getGoal(goal.id)?.progressNotes).toHaveLength(1);

    const auto = store.createAutomation({ name: '日报', cronExpression: '0 9 * * *', prompt: '总结昨天的工作', targetSessionId: 'main' });
    store.updateAutomation(auto.id, { enabled: false, lastOutcome: 'paused' });

    store.close();
    const reopened = new OrchestratorStore(dbPath);
    openStores.push(reopened);
    const recoveredCount = reopened.recoverAfterRestart();
    expect(recoveredCount).toBe(1);
    const t = reopened.getTaskRun('task_1')!;
    expect(t.status).toBe('cancelled');
    expect(t.planSteps[0].title).toBe('设计');
    expect(t.actions[0].toolName).toBe('sandbox_bash');
    expect(t.steerHistory).toEqual(['换成深色']);
    expect(reopened.getSession('main')?.runState).toBe('idle');
    expect(reopened.getSession('main')?.activeTaskTitle).toBeNull();
    expect(reopened.listArtifacts({ sessionId: 'main' })).toHaveLength(1);
    expect(reopened.getAutomation(auto.id)?.enabled).toBe(false);
    expect(reopened.getGoal(goal.id)?.progressNotes[0].note).toBe('已完成域名备案');
  });
});

describe('Personal Memory FTS5 (trigram + LIKE fallback) & deduplication', () => {
  it('indexes and searches CJK and Latin memories, syncs FTS on update/delete, and prioritizes pinned in relevantMemories', () => {
    const { store } = makeDb();
    const m1 = store.createMemory({ category: 'preference', content: '用户偏好深色主题的界面设计', pinned: true });
    store.createMemory({ category: 'preference', content: '用户喜欢浅色模式的白底排版' });
    store.createMemory({ category: 'fact', content: 'The API server listens on port 6005 in staging' });
    store.createMemory({ category: 'instruction', content: '代码提交前必须跑测试' });
    store.createMemory({ category: 'project', content: 'UI 框架统一使用 React 与 Tailwind' });

    // Trigram phrase match (CJK >= 3 chars)
    const darkHits = store.searchMemories('深色主题');
    expect(darkHits.map((m) => m.id)).toContain(m1.id);
    expect(store.searchMemories('主题').map((m) => m.id)).toContain(m1.id); // 2-char LIKE fallback

    // English FTS word
    expect(store.searchMemories('6005').map((m) => m.content)).toEqual(expect.arrayContaining([expect.stringContaining('6005')]));
    expect(store.searchMemories('staging').some((m) => m.content.includes('staging'))).toBe(true);

    // 2-char CJK LIKE fallback for port ("端口")
    store.createMemory({ category: 'fact', content: '预览服务端口默认是 3900' });
    expect(store.searchMemories('端口').some((m) => m.content.includes('3900'))).toBe(true);
    expect(store.searchMemories('UI').some((m) => m.content.includes('Tailwind'))).toBe(true);

    // Pinned always included first in relevantMemories
    const rel = store.relevantMemories('完全不相关的火星天文话题xyzabc');
    expect(rel[0].id).toBe(m1.id);

    // Update re-indexes FTS (triggers memories_au)
    store.updateMemory(m1.id, { content: '用户现在改用极光绿配色方案' });
    expect(store.searchMemories('极光绿')).toHaveLength(1);
    // Note: FTS5 OR query returns any trigram match; ensure old specific trigram absent.
    expect(store.searchMemories('极光绿配色').every((m) => m.content.includes('极光绿'))).toBe(true);

    // Delete removes from FTS (triggers memories_ad)
    store.deleteMemory(m1.id);
    expect(store.getMemory(m1.id)).toBeNull();
    expect(store.searchMemories('极光绿配色方案')).toHaveLength(0);

    // Malicious / FTS-special query characters must never crash SQLite MATCH.
    for (const q of ['" OR 1=1 --', ')( AND *', 'a"b"c', '***', '(((']) {
      expect(() => store.searchMemories(q, 5)).not.toThrow();
      expect(() => buildMemoryQuery(q)).not.toThrow();
    }
  });

  it('detects near-duplicate memories and parses/extracts distilled memories safely', async () => {
    expect(areMemoriesDuplicate('用户偏好深色主题', '用户偏好深色主题。')).toBe(true);
    expect(areMemoriesDuplicate('用户偏好深色主题的界面', '用户喜欢浅色主题')).toBe(false);
    expect(parseMemoryExtractionJson('```json\n{"memories":[{"category":"preference","content":"用户偏好深色主题"},{"category":"bogus","content":"有效的内容内容"},{"category":"fact","content":"短"}]}\n```')).toEqual([
      { category: 'preference', content: '用户偏好深色主题' },
      { category: 'fact', content: '有效的内容内容' }
    ]);

    const { store } = makeDb();
    store.createMemory({ category: 'preference', content: '用户偏好深色主题' });
    const llm = new ScriptedLlm([
      textResult(JSON.stringify({ memories: [
        { category: 'preference', content: '用户偏好深色主题' }, // duplicate -> skipped
        { category: 'project', content: '用户的博客项目位于 /home/user/workspace/blog' },
        { category: 'instruction', content: '回复尽量简洁' }
      ] }))
    ]);
    const created = await extractMemories({
      llm,
      model: 'deepseek-flash',
      store,
      sessionId: 'main',
      transcript: { userMessages: ['我的偏好你都记住了吗'], goal: '搭建博客', steers: [], summary: '完成了 Astro 博客搭建' }
    });
    expect(created).toHaveLength(2);
    expect(created.every((m) => m.sourceSessionId === 'main')).toBe(true);
    expect(llm.requests[0].jsonMode).toBe(true);

    // Fallback when jsonMode unsupported by endpoint: first call throws, second non-jsonMode succeeds.
    let call = 0;
    const flakyLlm: import('../../src/orchestrator/llm.js').LlmClient = {
      async complete(req) {
        call += 1;
        if (req.jsonMode) throw new Error('response_format unsupported');
        return textResult('[{"category":"profile","content":"用户是一名全栈工程师"}]');
      }
    };
    const fallbackCreated = await extractMemories({
      llm: flakyLlm,
      model: 'deepseek-flash',
      store,
      sessionId: 'main',
      transcript: { userMessages: ['我是全栈工程师'], goal: '自我介绍', steers: [], summary: '' }
    });
    expect(call).toBe(2);
    expect(fallbackCreated.map((m) => m.content)).toEqual(['用户是一名全栈工程师']);
  });
});

describe('utilities: skills scan parser, cron validation, sandbox path resolution', () => {
  it('parseSkillScan parses SKILL.md frontmatter blocks', () => {
    const output = [
      '',
      '@@MANUS_NEXT_SKILL@@custom-pdf',
      '---',
      'name: Custom PDF Tool',
      'description: "Render PDFs quickly"',
      '---',
      '# Custom PDF',
      'Usage notes',
      '@@MANUS_NEXT_SKILL@@no-frontmatter',
      '# Fallback Heading',
      'First real paragraph here.'
    ].join('\n');
    const skills = parseSkillScan(output);
    expect(skills).toHaveLength(2);
    expect(skills[0]).toMatchObject({ slug: 'custom-pdf', name: 'Custom PDF Tool', description: 'Render PDFs quickly', sandboxPath: '/home/user/skills/custom-pdf' });
    expect(skills[1].slug).toBe('no-frontmatter');
    expect(skills[1].description).toContain('First real paragraph');
  });

  it('validates cron expressions and resolves sandbox paths safely', () => {
    expect(isValidCron('0 9 * * *')).toBe(true);
    expect(isValidCron('*/5 * * * *')).toBe(true);
    expect(isValidCron('not a cron')).toBe(false);
    expect(isValidCron('0 99 * * *')).toBe(false);
    expect(resolveSandboxPath('blog', '/home/user/workspace')).toBe('/home/user/workspace/blog');
    expect(resolveSandboxPath('~/notes/a.md', '/home/user/workspace')).toBe('/home/user/notes/a.md');
    expect(resolveSandboxPath('/etc/hostname', '/home/user/workspace')).toBe('/etc/hostname');
  });
});
