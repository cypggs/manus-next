import { useEffect, useMemo, useRef } from 'react';
import type { ChatMessage, TaskRunRecord } from '@manus-next/shared';
import {
  FileCode2,
  FolderOpen,
  Globe,
  Monitor,
  PanelLeftOpen,
  Pin,
  Sparkles,
  Terminal
} from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';
import { SessionStatusDot, sessionRunStateLabel } from '../common/StatusDot';
import { ChatComposer } from './ChatComposer';
import { MessageBubble } from './MessageBubble';
import { TaskExecutionCard } from './TaskExecutionCard';

type TimelineEntry =
  | { kind: 'message'; id: string; ts: number; message: ChatMessage }
  | { kind: 'task'; id: string; ts: number; task: TaskRunRecord };

const STARTER_CARDS = [
  {
    icon: FileCode2,
    tag: '交互式产物',
    title: '构建可实时预览的 HTML 仪表盘',
    prompt:
      '在共享工作区 /home/user/workspace/dashboard.html 创建一个美观的深浅色自适应个人效率与算力监控 HTML 仪表盘，使用模拟趋势图并注册为可预览产物。'
  },
  {
    icon: Globe,
    tag: '可视化浏览器',
    title: '打开共享浏览器完成深度调研',
    prompt:
      '打开共享浏览器访问 Hacker News 首页，总结今日最受关注的 5 篇 AI / 开源工程话题，并在工作区生成一份结构化 Markdown 简报。'
  },
  {
    icon: Terminal,
    tag: '共享沙箱',
    title: '巡检云电脑环境与工作区目录',
    prompt:
      '检查我这台共享云计算机的 Python、Node、浏览器与工作区 /home/user/workspace 当前状态，整理成清晰的清单。'
  },
  {
    icon: Sparkles,
    tag: '个人智能体',
    title: '记住我的偏好与工作习惯',
    prompt:
      '请记住我的长期偏好：默认使用中文沟通，代码优先 TypeScript 与清晰模块化设计，生成的文档尽量带图表与可执行示例。'
  }
];

export function ChatWorkspace() {
  const {
    sidebarOpen,
    setSidebarOpen,
    computerOpen,
    setComputerOpen,
    setComputerTab,
    setMobilePane,
    activeSession,
    activeMessages,
    activeTasks,
    activeArtifacts,
    sessionLoading,
    skills,
    prefillComposer,
    openFileInComputer
  } = useWorkspace();

  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const hasActiveTask = useMemo(
    () =>
      activeSession.runState === 'executing' ||
      activeSession.runState === 'steering' ||
      activeSession.runState === 'thinking' ||
      activeTasks.some((t) => t.status === 'running' || t.status === 'queued'),
    [activeSession.runState, activeTasks]
  );

  /* Interleave messages and tasks in natural chronological timeline order */
  const timeline = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    for (const m of activeMessages) {
      entries.push({
        kind: 'message',
        id: `m-${m.id}`,
        ts: Date.parse(m.createdAt || '0') || 0,
        message: m
      });
    }
    for (const t of activeTasks) {
      entries.push({
        kind: 'task',
        id: `t-${t.id}`,
        ts: Date.parse(t.startedAt || '0') || 0,
        task: t
      });
    }
    entries.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      // If timestamps tie, show message before task
      if (a.kind !== b.kind) return a.kind === 'message' ? -1 : 1;
      return 0;
    });
    return entries;
  }, [activeMessages, activeTasks]);

  /* Auto-scroll smoothly when near bottom and new messages/actions stream in */
  const lastActionCount = useMemo(
    () => activeTasks.reduce((sum, t) => sum + (t.actions?.length ?? 0), 0),
    [activeTasks]
  );
  const lastMessageContentLen = activeMessages[activeMessages.length - 1]?.content.length ?? 0;

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom < 220) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [timeline.length, lastActionCount, lastMessageContentLen, activeSession.id]);

  return (
    <section className="flex h-full min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
      {/* Top Session Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {!sidebarOpen && (
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              title="展开侧边栏"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          )}

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {activeSession.kind === 'main' && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-brand)]">
                  <Pin className="h-2.5 w-2.5" />
                  主会话
                </span>
              )}
              <h1 className="truncate text-[14px] font-semibold tracking-tight text-[var(--ink-primary)]">
                {activeSession.title}
              </h1>
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--ink-secondary)]">
                <SessionStatusDot state={activeSession.runState} size="xs" />
                {sessionRunStateLabel(activeSession.runState)}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setComputerTab('files');
              setComputerOpen(true);
              setMobilePane('computer');
            }}
            className="hidden items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--ink-primary)] md:inline-flex"
            title="打开共享工作区文件"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-brand)]" />
            <span className="max-w-[150px] truncate">{activeSession.workspaceSubdir}</span>
          </button>

          {!computerOpen && (
            <button
              type="button"
              onClick={() => {
                setComputerOpen(true);
                setMobilePane('computer');
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--ink-primary)] transition hover:border-[var(--border-strong)]"
            >
              <Monitor className="h-3.5 w-3.5 text-[var(--accent-live)]" />
              <span>Manus&apos;s Computer</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Scrollable Stream */}
      <div
        ref={scrollContainerRef}
        className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6"
      >
        <div className="mx-auto max-w-[780px]">
          {sessionLoading && timeline.length === 0 ? (
            <div className="space-y-4 py-12">
              <div className="h-5 w-48 animate-pulse rounded bg-[var(--bg-hover)]" />
              <div className="h-24 w-full animate-pulse rounded-2xl bg-[var(--bg-hover)]" />
              <div className="h-16 w-2/3 animate-pulse rounded-2xl bg-[var(--bg-hover)]" />
            </div>
          ) : timeline.length === 0 ? (
            /* Editorial Welcome State */
            <div className="py-8 sm:py-14">
              <div className="mb-8">
                <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--ink-secondary)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-live)]" />
                  共享持久化云电脑 · 无感双通道执行 · 随时插话纠偏
                </div>
                <h2 className="mt-4 text-[26px] font-semibold tracking-tight text-[var(--ink-primary)] sm:text-[30px]">
                  {activeSession.kind === 'main'
                    ? '你好，我是你的个人电脑智能体。'
                    : `旁聊 · ${activeSession.title}`}
                </h2>
                <p className="mt-2 max-w-[580px] text-[14.5px] leading-relaxed text-[var(--ink-secondary)]">
                  {activeSession.kind === 'main'
                    ? '直接交代任何任务或问题。复杂执行会自动在右侧共享云电脑中推进，你可以随时打字插话、实时观看桌面与终端，或一键接管控制。'
                    : '此旁聊拥有独立的对话上下文，不会干扰主会话，同时可直接访问同一台云电脑与 /home/user/workspace 中的所有文件。'}
                </p>
              </div>

              {/* Starter Prompt Cards */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {STARTER_CARDS.map((card) => {
                  const Icon = card.icon;
                  return (
                    <button
                      key={card.title}
                      type="button"
                      onClick={() => prefillComposer(card.prompt)}
                      className="group flex flex-col items-start rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition hover:border-[var(--border-strong)] hover:shadow-[var(--shadow-card)]"
                    >
                      <div className="flex w-full items-center justify-between">
                        <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] transition group-hover:border-[var(--border-default)]">
                          <Icon className="h-4 w-4" />
                        </span>
                        <span className="rounded-md bg-[var(--bg-hover)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--ink-muted)]">
                          {card.tag}
                        </span>
                      </div>
                      <div className="mt-3 text-[13.5px] font-semibold text-[var(--ink-primary)]">
                        {card.title}
                      </div>
                      <div className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--ink-muted)]">
                        {card.prompt}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Quick Skill Triggers */}
              {skills.length > 0 && (
                <div className="mt-6">
                  <div className="mb-2 text-[11px] font-medium text-[var(--ink-muted)]">
                    沙箱内置技能快捷触发
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {skills.slice(0, 6).map((skill) => (
                      <button
                        key={skill.slug}
                        type="button"
                        onClick={() =>
                          prefillComposer(`请使用内置技能「${skill.name}」帮我完成：`)
                        }
                        className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
                      >
                        {skill.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Unified Chronological Conversation & Task Stream */
            <div className="space-y-5">
              {timeline.map((entry) =>
                entry.kind === 'message' ? (
                  <MessageBubble
                    key={entry.id}
                    message={entry.message}
                    hasActiveTask={hasActiveTask}
                  />
                ) : (
                  <TaskExecutionCard key={entry.id} task={entry.task} />
                )
              )}

              {/* Subtle live thinking pulse when waiting for coordinator response */}
              {activeSession.runState === 'thinking' &&
                activeMessages[activeMessages.length - 1]?.role === 'user' && (
                  <div className="flex items-center gap-3">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-[12px] font-bold text-[var(--ink-primary)]">
                      M
                    </div>
                    <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-secondary)]">
                      <span className="flex gap-1">
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--ink-secondary)] [animation-delay:-0.2s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--ink-secondary)] [animation-delay:-0.1s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--ink-secondary)]" />
                      </span>
                      正在响应…
                    </div>
                  </div>
                )}

              {/* Session Delivered Artifacts Strip */}
              {activeArtifacts.length > 0 && (
                <div className="pl-10">
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                    <div className="mb-2 text-[11px] font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                      本会话已交付产物 ({activeArtifacts.length})
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {activeArtifacts.map((art) => (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => openFileInComputer(art.sandboxPath)}
                          className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-left transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                        >
                          <FileCode2 className="h-4 w-4 shrink-0 text-[var(--accent-brand)]" />
                          <div className="min-w-0">
                            <div className="max-w-[200px] truncate text-[12.5px] font-medium text-[var(--ink-primary)]">
                              {art.title}
                            </div>
                            <div className="max-w-[200px] truncate font-mono text-[10.5px] text-[var(--ink-muted)]">
                              {art.kind.toUpperCase()} · {art.sandboxPath}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div ref={scrollEndRef} className="h-2" />
            </div>
          )}
        </div>
      </div>

      {/* Unified Smart Composer (Live Mid-Run Interruption Ready) */}
      <ChatComposer isRunning={hasActiveTask} />
    </section>
  );
}
